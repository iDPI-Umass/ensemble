import * as DefaultSecretsManagerSdk from '@aws-sdk/client-secrets-manager';
import { resolveServiceInput } from './helpers/index.js';

const DEFAULT_CLIENT_OPTIONS = { region: 'us-east-1' };
const DEFAULT_CACHE_TTL_MS = 60_000;

function isResourceNotFound(error) {
  return (
    error?.name === 'ResourceNotFoundException' ||
    /ResourceNotFoundException/.test(String(error))
  );
}

function parseSecretBundle(name, rawName, secretString) {
  try {
    return JSON.parse(secretString);
  } catch (cause) {
    throw new Error(
      `Unable to parse JSON for secrets bundle [ ${name} ], using reference [ ${rawName} ]`,
      { cause }
    );
  }
}

export function parseSecretName(name) {
  if (!name) {
    return [];
  }

  return name.split('/');
}

export class SecretsManager {
  constructor(sdkOrConfig, passedOptions) {
    const { sdk, options } = resolveServiceInput({
      defaultSdk: DefaultSecretsManagerSdk,
      clientKey: 'SecretsManager',
      sdkOrConfig,
      passedOptions,
      defaultOptions: DEFAULT_CLIENT_OPTIONS,
    });
    const {
      cacheTtl = DEFAULT_CACHE_TTL_MS,
      now = Date.now,
      ...clientOptions
    } = options;

    this.sdk = sdk;
    this.options = clientOptions;
    this.cacheTtl = cacheTtl;
    this.now = now;
    this.secrets = new Map();
    this.client = new sdk.SecretsManager(clientOptions);
  }

  parseSecretName(name) {
    return parseSecretName(name);
  }

  async hasSecret(rawName) {
    const [name] = parseSecretName(rawName);

    try {
      await this.client.describeSecret({ SecretId: name });
      return true;
    } catch (error) {
      if (isResourceNotFound(error)) {
        return false;
      }
      throw error;
    }
  }

  async readSecretRecord(name) {
    const cached = this.secrets.get(name);
    if (cached && this.now() < cached.expires) {
      return cached.value;
    }

    const value = await this.client.getSecretValue({ SecretId: name });
    this.secrets.set(name, {
      value,
      expires: this.now() + this.cacheTtl,
    });
    return value;
  }

  async getSecret(rawName) {
    const [name, subName] = parseSecretName(rawName);
    const { SecretString } = await this.readSecretRecord(name);

    if (subName == null) {
      return SecretString;
    }

    const bundle = parseSecretBundle(name, rawName, SecretString);
    return bundle?.[subName];
  }

  async getSecretARN(rawName) {
    const [name] = parseSecretName(rawName);
    const { ARN } = await this.readSecretRecord(name);
    return ARN;
  }

  getWildcardARN(name) {
    const region = this.options.region ?? DEFAULT_CLIENT_OPTIONS.region;
    return `arn:aws:secretsmanager:${region}:*:secret:${name}`;
  }

  async getSecretReference(rawName) {
    const [name, subName = ''] = parseSecretName(rawName);
    const { VersionId } = await this.readSecretRecord(name);
    return `{{resolve:secretsmanager:${name}:SecretString:${subName}::${VersionId}}}`;
  }

  async updateSecret(rawName, value) {
    const [name, subName] = parseSecretName(rawName);

    if (subName != null) {
      const bundle = parseSecretBundle(name, rawName, await this.getSecret(name));
      bundle[subName] = value;
      return this.client.updateSecret({
        SecretId: name,
        SecretString: JSON.stringify(bundle),
      });
    }

    return this.client.updateSecret({
      SecretId: name,
      SecretString: value,
    });
  }

  async createSecret(rawName, value) {
    const [name, subName] = parseSecretName(rawName);
    const secretString =
      subName != null ? JSON.stringify({ [subName]: value }) : value;

    return this.client.createSecret({
      Name: name,
      SecretString: secretString,
    });
  }

  async setSecret(rawName, value) {
    const [name] = parseSecretName(rawName);
    const response = (await this.hasSecret(name))
      ? await this.updateSecret(rawName, value)
      : await this.createSecret(rawName, value);

    this.secrets.delete(name);
    return response;
  }

  async deleteSecret(rawName) {
    const [name, subName] = parseSecretName(rawName);

    if (subName != null) {
      const bundle = parseSecretBundle(name, rawName, await this.getSecret(name));
      delete bundle[subName];
      const response = await this.client.updateSecret({
        SecretId: name,
        SecretString: JSON.stringify(bundle),
      });
      this.secrets.delete(name);
      return response;
    }

    const response = await this.client.deleteSecret({
      SecretId: name,
      ForceDeleteWithoutRecovery: true,
    });
    this.secrets.delete(name);
    return response;
  }
}
