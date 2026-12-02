import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as SecretsManagerSdk from '@aws-sdk/client-secrets-manager';
import { mockClient } from 'aws-sdk-client-mock';
import { Ensemble, SecretsManager, parseSecretName } from '../src/index.js';

const secretsMock = mockClient(SecretsManagerSdk.SecretsManagerClient);

function createNotFoundError(message = 'Secrets Manager cannot find the specified secret.') {
  return new SecretsManagerSdk.ResourceNotFoundException({
    message,
    $metadata: { httpStatusCode: 400 },
  });
}

describe('Ensemble.SecretsManager', () => {
  let secrets;
  let currentTime;

  beforeEach(() => {
    secretsMock.reset();
    currentTime = 1_000_000;
    secrets = new Ensemble.SecretsManager(SecretsManagerSdk, {
      region: 'us-east-1',
      cacheTtl: 60_000,
      now: () => currentTime,
    });
  });

  it('supports default SDK fallback and option overrides', async () => {
    const defaultSecrets = new Ensemble.SecretsManager();
    assert.equal(defaultSecrets.sdk, SecretsManagerSdk);
    assert.deepEqual(defaultSecrets.options, { region: 'us-east-1' });

    const regionalSecrets = new Ensemble.SecretsManager({
      region: 'us-west-2',
      cacheTtl: 15_000,
    });
    assert.equal(regionalSecrets.sdk, SecretsManagerSdk);
    assert.deepEqual(regionalSecrets.options, { region: 'us-west-2' });
    assert.equal(regionalSecrets.cacheTtl, 15_000);

    secretsMock
      .on(SecretsManagerSdk.DescribeSecretCommand, { SecretId: 'default-check' })
      .resolves({ Name: 'default-check' });
    assert.equal(await defaultSecrets.hasSecret('default-check'), true);
  });

  it('parses plain and bundled secret names', () => {
    assert.deepEqual(parseSecretName(), []);
    assert.deepEqual(parseSecretName('db-password'), ['db-password']);
    assert.deepEqual(secrets.parseSecretName('credentials/stripe'), ['credentials', 'stripe']);
  });

  it('checks secret existence via describeSecret and rethrows unexpected errors', async () => {
    secretsMock
      .on(SecretsManagerSdk.DescribeSecretCommand, { SecretId: 'api-keys' })
      .resolves({ Name: 'api-keys' });

    secretsMock
      .on(SecretsManagerSdk.DescribeSecretCommand, { SecretId: 'missing' })
      .rejects(createNotFoundError());

    const forbidden = new Error('Not authorized');
    forbidden.name = 'AccessDeniedException';
    secretsMock
      .on(SecretsManagerSdk.DescribeSecretCommand, { SecretId: 'forbidden' })
      .rejects(forbidden);

    assert.equal(await secrets.hasSecret('api-keys'), true);
    assert.equal(await secrets.hasSecret('api-keys/stripe'), true);
    assert.equal(await secrets.hasSecret('missing'), false);
    await assert.rejects(() => secrets.hasSecret('forbidden'), /Not authorized/);
  });

  it('reads secrets, ARNs, wildcard ARNs, and CloudFormation references with TTL caching', async () => {
    const secretArn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-password-999aaa';

    secretsMock
      .on(SecretsManagerSdk.GetSecretValueCommand, { SecretId: 'db-password' })
      .resolvesOnce({
        ARN: secretArn,
        Name: 'db-password',
        VersionId: 'ver-1',
        SecretString: 'initial-secret',
      })
      .resolvesOnce({
        ARN: secretArn,
        Name: 'db-password',
        VersionId: 'ver-2',
        SecretString: 'rotated-secret',
      });

    assert.equal(await secrets.getSecret('db-password'), 'initial-secret');
    assert.equal(await secrets.getSecretARN('db-password'), secretArn);
    assert.equal(
      await secrets.getSecretReference('db-password'),
      '{{resolve:secretsmanager:db-password:SecretString:::ver-1}}'
    );
    assert.equal(
      secrets.getWildcardARN('db-password-*'),
      'arn:aws:secretsmanager:us-east-1:*:secret:db-password-*'
    );

    assert.equal(secretsMock.commandCalls(SecretsManagerSdk.GetSecretValueCommand).length, 1);

    currentTime += 60_000;
    assert.equal(await secrets.getSecret('db-password'), 'rotated-secret');
    assert.equal(secretsMock.commandCalls(SecretsManagerSdk.GetSecretValueCommand).length, 2);

    const euSecrets = new SecretsManager({
      sdk: SecretsManagerSdk,
      options: { region: 'eu-west-1' },
    });
    assert.equal(
      euSecrets.getWildcardARN('service-token'),
      'arn:aws:secretsmanager:eu-west-1:*:secret:service-token'
    );
  });

  it('reads JSON bundle subkeys and throws a descriptive error on invalid JSON', async () => {
    secretsMock
      .on(SecretsManagerSdk.GetSecretValueCommand, { SecretId: 'oauth' })
      .resolves({
        ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:oauth-Ab12Cd',
        Name: 'oauth',
        VersionId: 'bundle-v1',
        SecretString: JSON.stringify({ clientId: 'id-123', clientSecret: 'secret-456' }),
      });

    assert.equal(await secrets.getSecret('oauth/clientId'), 'id-123');
    assert.equal(await secrets.getSecret('oauth/clientSecret'), 'secret-456');
    assert.equal(await secrets.getSecret('oauth/unknown'), undefined);
    assert.equal(
      await secrets.getSecretReference('oauth/clientSecret'),
      '{{resolve:secretsmanager:oauth:SecretString:clientSecret::bundle-v1}}'
    );
    assert.equal(secretsMock.commandCalls(SecretsManagerSdk.GetSecretValueCommand).length, 1);

    secretsMock
      .on(SecretsManagerSdk.GetSecretValueCommand, { SecretId: 'corrupt' })
      .resolves({
        Name: 'corrupt',
        VersionId: 'v1',
        SecretString: 'not-json',
      });

    await assert.rejects(
      () => secrets.getSecret('corrupt/apiKey'),
      /Unable to parse JSON for secrets bundle \[ corrupt \], using reference \[ corrupt\/apiKey \]/
    );
  });

  it('creates, updates, and deletes plain secrets while invalidating cached entries', async () => {
    secretsMock
      .on(SecretsManagerSdk.DescribeSecretCommand, { SecretId: 'app-token' })
      .rejectsOnce(createNotFoundError())
      .resolves({ Name: 'app-token' });

    secretsMock.on(SecretsManagerSdk.CreateSecretCommand).resolves({ VersionId: 'v1' });
    secretsMock.on(SecretsManagerSdk.UpdateSecretCommand).resolves({ VersionId: 'v2' });
    secretsMock.on(SecretsManagerSdk.DeleteSecretCommand).resolves({});

    secretsMock
      .on(SecretsManagerSdk.GetSecretValueCommand, { SecretId: 'app-token' })
      .resolvesOnce({ Name: 'app-token', VersionId: 'v1', SecretString: 'token-v1' })
      .resolvesOnce({ Name: 'app-token', VersionId: 'v2', SecretString: 'token-v2' });

    await secrets.setSecret('app-token', 'token-v1');
    assert.deepEqual(
      secretsMock.commandCalls(SecretsManagerSdk.CreateSecretCommand)[0].args[0].input,
      { Name: 'app-token', SecretString: 'token-v1' }
    );
    assert.equal(await secrets.getSecret('app-token'), 'token-v1');

    await secrets.setSecret('app-token', 'token-v2');
    assert.deepEqual(
      secretsMock.commandCalls(SecretsManagerSdk.UpdateSecretCommand)[0].args[0].input,
      { SecretId: 'app-token', SecretString: 'token-v2' }
    );
    assert.equal(await secrets.getSecret('app-token'), 'token-v2');

    await secrets.deleteSecret('app-token');
    assert.deepEqual(
      secretsMock.commandCalls(SecretsManagerSdk.DeleteSecretCommand)[0].args[0].input,
      { SecretId: 'app-token', ForceDeleteWithoutRecovery: true }
    );
    assert.equal(secrets.secrets.has('app-token'), false);
  });

  it('creates, merges, and deletes keys within a JSON secret bundle', async () => {
    secretsMock
      .on(SecretsManagerSdk.DescribeSecretCommand, { SecretId: 'providers' })
      .rejectsOnce(createNotFoundError())
      .resolves({ Name: 'providers' });

    secretsMock.on(SecretsManagerSdk.CreateSecretCommand).resolves({ VersionId: 'v1' });
    secretsMock.on(SecretsManagerSdk.UpdateSecretCommand).resolves({ VersionId: 'v2' });

    await secrets.setSecret('providers/stripe', 'sk_1');
    assert.deepEqual(
      secretsMock.commandCalls(SecretsManagerSdk.CreateSecretCommand)[0].args[0].input,
      { Name: 'providers', SecretString: JSON.stringify({ stripe: 'sk_1' }) }
    );

    secretsMock
      .on(SecretsManagerSdk.GetSecretValueCommand, { SecretId: 'providers' })
      .resolvesOnce({
        Name: 'providers',
        VersionId: 'v1',
        SecretString: JSON.stringify({ stripe: 'sk_1' }),
      })
      .resolvesOnce({
        Name: 'providers',
        VersionId: 'v2',
        SecretString: JSON.stringify({ stripe: 'sk_1', github: 'ghp_2' }),
      });

    await secrets.setSecret('providers/github', 'ghp_2');
    assert.deepEqual(
      secretsMock.commandCalls(SecretsManagerSdk.UpdateSecretCommand)[0].args[0].input,
      {
        SecretId: 'providers',
        SecretString: JSON.stringify({ stripe: 'sk_1', github: 'ghp_2' }),
      }
    );

    await secrets.deleteSecret('providers/stripe');
    assert.deepEqual(
      secretsMock.commandCalls(SecretsManagerSdk.UpdateSecretCommand)[1].args[0].input,
      {
        SecretId: 'providers',
        SecretString: JSON.stringify({ github: 'ghp_2' }),
      }
    );
  });
});
