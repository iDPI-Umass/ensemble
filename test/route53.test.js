import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as Route53Sdk from '@aws-sdk/client-route-53';
import * as CloudFormationSdk from '@aws-sdk/client-cloudformation';
import { mockClient } from 'aws-sdk-client-mock';
import { Ensemble, extractTopLevelDomain } from '../src/index.js';

const route53Mock = mockClient(Route53Sdk.Route53Client);
const cfMock = mockClient(CloudFormationSdk.CloudFormationClient);

describe('Ensemble.Route53', () => {
  let route53;
  let cloudformation;

  beforeEach(() => {
    route53Mock.reset();
    cfMock.reset();
    cloudformation = new Ensemble.CloudFormation(CloudFormationSdk, {
      region: 'us-east-1',
      pollInterval: 0,
    });
    route53 = new Ensemble.Route53(Route53Sdk, {
      region: 'us-east-1',
      cloudformation,
    });
  });

  it('supports default SDK fallback, default CloudFormation wiring, and extractTopLevelDomain export', async () => {
    assert.equal(extractTopLevelDomain('www.gobo.social'), 'gobo.social');

    const defaultRoute53 = new Ensemble.Route53();
    assert.equal(defaultRoute53.sdk, Route53Sdk);
    assert.deepEqual(defaultRoute53.options, { region: 'us-east-1' });
    assert.ok(defaultRoute53.cloudformation instanceof Ensemble.CloudFormation);

    const configuredRoute53 = new Ensemble.Route53({
      region: 'us-west-2',
      cloudformation,
    });
    assert.deepEqual(configuredRoute53.options, { region: 'us-west-2' });
    assert.equal(configuredRoute53.cloudformation, cloudformation);

    route53Mock.on(Route53Sdk.ListHostedZonesCommand).resolves({
      HostedZones: [{ Id: 'ZDEFAULT', Name: 'example.com.' }],
    });
    assert.equal(await defaultRoute53.getHostedZoneID('example.com'), 'ZDEFAULT');
  });

  it('finds hosted zone and hosted zone ID by stripping trailing dots', async () => {
    const rawZone = {
      Id: '/hostedzone/Z1111111111111',
      Name: 'example.com.',
    };

    route53Mock.on(Route53Sdk.ListHostedZonesCommand, { MaxItems: '100' }).resolves({
      HostedZones: [
        { Id: '/hostedzone/Z2222222222222', Name: 'other.org.' },
        rawZone,
      ],
    });

    const zone = await route53.getHostedZone('example.com');
    assert.deepEqual(zone, {
      id: '/hostedzone/Z1111111111111',
      _: rawZone,
    });

    assert.equal(await route53.getHostedZoneID('example.com'), '/hostedzone/Z1111111111111');
    assert.equal(await route53.getHostedZone('missing.com'), undefined);
    assert.equal(await route53.getHostedZoneID('missing.com'), undefined);
  });

  it('lists, gets, and checks DNS records in a hosted zone', async () => {
    route53Mock.on(Route53Sdk.ListHostedZonesCommand).resolves({
      HostedZones: [{ Id: 'Z123456789', Name: 'example.com.' }],
    });

    const rawRecord = {
      Name: 'api.example.com.',
      Type: 'A',
      TTL: 300,
      ResourceRecords: [{ Value: '192.0.2.1' }],
    };

    route53Mock.on(Route53Sdk.ListResourceRecordSetsCommand).resolves({
      ResourceRecordSets: [rawRecord],
    });

    const records = await route53.listRecords('example.com');
    assert.equal(records.length, 1);
    assert.deepEqual(records[0], {
      name: 'api.example.com',
      type: 'A',
      ttl: 300,
      values: ['192.0.2.1'],
      aliasTarget: undefined,
      _: rawRecord,
    });

    const found = await route53.getRecord('api.example.com', 'A');
    assert.equal(found.name, 'api.example.com');
    assert.equal(await route53.hasRecord('api.example.com', 'A'), true);
    assert.equal(await route53.hasRecord('missing.example.com', 'A'), false);
  });

  it('adds, edits, and removes DNS records via ChangeResourceRecordSets', async () => {
    route53Mock.on(Route53Sdk.ListHostedZonesCommand).resolves({
      HostedZones: [{ Id: 'Z123456789', Name: 'example.com.' }],
    });
    route53Mock.on(Route53Sdk.ChangeResourceRecordSetsCommand).resolves({
      ChangeInfo: { Id: '/change/C1', Status: 'PENDING' },
    });

    await route53.addRecord({
      name: 'api.example.com',
      type: 'A',
      ttl: 600,
      value: '192.0.2.10',
    });

    assert.deepEqual(
      route53Mock.commandCalls(Route53Sdk.ChangeResourceRecordSetsCommand)[0].args[0].input,
      {
        HostedZoneId: 'Z123456789',
        ChangeBatch: {
          Changes: [
            {
              Action: 'CREATE',
              ResourceRecordSet: {
                Name: 'api.example.com',
                Type: 'A',
                TTL: 600,
                ResourceRecords: [{ Value: '192.0.2.10' }],
              },
            },
          ],
        },
      }
    );

    await route53.editRecord({
      name: 'api.example.com',
      type: 'CNAME',
      ttl: 300,
      value: 'target.example.com',
    });

    assert.deepEqual(
      route53Mock.commandCalls(Route53Sdk.ChangeResourceRecordSetsCommand)[1].args[0].input,
      {
        HostedZoneId: 'Z123456789',
        ChangeBatch: {
          Changes: [
            {
              Action: 'UPSERT',
              ResourceRecordSet: {
                Name: 'api.example.com',
                Type: 'CNAME',
                TTL: 300,
                ResourceRecords: [{ Value: 'target.example.com' }],
              },
            },
          ],
        },
      }
    );

    const existingRecord = {
      Name: 'api.example.com.',
      Type: 'A',
      TTL: 600,
      ResourceRecords: [{ Value: '192.0.2.10' }],
    };

    route53Mock.on(Route53Sdk.ListResourceRecordSetsCommand).resolves({
      ResourceRecordSets: [existingRecord],
    });

    await route53.removeRecord('api.example.com', 'A');

    assert.deepEqual(
      route53Mock.commandCalls(Route53Sdk.ChangeResourceRecordSetsCommand)[2].args[0].input,
      {
        HostedZoneId: 'Z123456789',
        ChangeBatch: {
          Changes: [
            {
              Action: 'DELETE',
              ResourceRecordSet: existingRecord,
            },
          ],
        },
      }
    );
  });

  it('addSubdomain and removeSubdomain manage the Route53 RecordSetGroup stack', async () => {
    route53Mock.on(Route53Sdk.ListHostedZonesCommand).resolves({
      HostedZones: [{ Id: 'Z123456789', Name: 'example.com.' }],
    });

    cfMock
      .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'domain-api-example-com' })
      .rejectsOnce(new Error('Does not exist'))
      .resolvesOnce({
        Stacks: [{ StackName: 'domain-api-example-com', StackStatus: 'CREATE_COMPLETE' }],
      });

    cfMock.on(CloudFormationSdk.CreateStackCommand).resolves({});
    cfMock.on(CloudFormationSdk.DeleteStackCommand).resolves({});

    const stack = await route53.addSubdomain('api.example.com', 'd12345.cloudfront.net');
    assert.equal(stack.status, 'CREATE_COMPLETE');

    const createCall = cfMock.commandCalls(CloudFormationSdk.CreateStackCommand)[0].args[0].input;
    assert.equal(createCall.StackName, 'domain-api-example-com');
    assert.deepEqual(JSON.parse(createCall.TemplateBody), {
      AWSTemplateFormatVersion: '2010-09-09',
      Description: 'Create subdomain [ api.example.com ]',
      Resources: {
        Subdomain: {
          Type: 'AWS::Route53::RecordSetGroup',
          Properties: {
            HostedZoneId: 'Z123456789',
            RecordSets: [
              {
                Name: 'api.example.com',
                Type: 'A',
                AliasTarget: {
                  DNSName: 'd12345.cloudfront.net',
                  EvaluateTargetHealth: false,
                  HostedZoneId: 'Z2FDTNDATAQYW2',
                },
              },
            ],
          },
        },
      },
    });

    await route53.removeSubdomain('api.example.com');
    assert.deepEqual(
      cfMock.commandCalls(CloudFormationSdk.DeleteStackCommand)[0].args[0].input,
      { StackName: 'domain-api-example-com' }
    );
  });
});
