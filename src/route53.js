import * as DefaultRoute53Sdk from '@aws-sdk/client-route-53';
import { CloudFormation } from './cloudformation.js';
import { isString, resolveServiceInput } from './helpers/index.js';

const DEFAULT_CLIENT_OPTIONS = { region: 'us-east-1' };
const MAX_HOSTED_ZONES = '100';
const CLOUDFRONT_HOSTED_ZONE_ID = 'Z2FDTNDATAQYW2';
const DEFAULT_RECORD_TYPE = 'A';
const DEFAULT_TTL = 300;

function resolveCloudFormationInstance({ cloudformation, sdk, clientOptions }) {
  if (cloudformation === null) {
    return undefined;
  }

  if (typeof cloudformation?.deployStack === 'function') {
    return cloudformation;
  }

  if (cloudformation?.CloudFormation) {
    return new CloudFormation(cloudformation, clientOptions);
  }

  if (sdk?.CloudFormation) {
    return new CloudFormation(sdk, clientOptions);
  }

  return new CloudFormation(undefined, clientOptions);
}

export function extractTopLevelDomain(domain) {
  return domain.split('.').slice(-2).join('.');
}

function stripTrailingDot(zoneName = '') {
  return zoneName.replace(/\.$/, '');
}

function matchesHostedZone(domain) {
  const normalizedDomain = stripTrailingDot(domain);
  return (zone) => stripTrailingDot(zone.Name) === normalizedDomain;
}

function formatHostedZone(zone) {
  if (!zone) {
    return undefined;
  }

  return {
    id: zone.Id,
    _: zone,
  };
}

function normalizeRecordValues({ value, values }) {
  const list = values ?? (value !== undefined ? [value] : []);
  return list.map((entry) => (isString(entry) ? { Value: String(entry) } : entry));
}

function buildAliasTarget(aliasTarget) {
  if (isString(aliasTarget)) {
    return {
      DNSName: String(aliasTarget),
      EvaluateTargetHealth: false,
      HostedZoneId: CLOUDFRONT_HOSTED_ZONE_ID,
    };
  }

  return {
    DNSName: aliasTarget.dnsName ?? aliasTarget.DNSName,
    EvaluateTargetHealth:
      aliasTarget.evaluateTargetHealth ?? aliasTarget.EvaluateTargetHealth ?? false,
    HostedZoneId:
      aliasTarget.hostedZoneId ?? aliasTarget.HostedZoneId ?? CLOUDFRONT_HOSTED_ZONE_ID,
  };
}

function buildResourceRecordSet({
  name,
  type = DEFAULT_RECORD_TYPE,
  ttl = DEFAULT_TTL,
  value,
  values,
  aliasTarget,
}) {
  if (aliasTarget) {
    return {
      Name: name,
      Type: type,
      AliasTarget: buildAliasTarget(aliasTarget),
    };
  }

  return {
    Name: name,
    Type: type,
    TTL: ttl,
    ResourceRecords: normalizeRecordValues({ value, values }),
  };
}

function buildChangeBatch(action, resourceRecordSet) {
  return {
    Changes: [
      {
        Action: action,
        ResourceRecordSet: resourceRecordSet,
      },
    ],
  };
}

function matchesRecordSet(name, type) {
  const normalizedName = stripTrailingDot(name);
  return (record) =>
    stripTrailingDot(record.Name) === normalizedName &&
    (!type || record.Type === type);
}

function formatRecordSet(record) {
  if (!record) {
    return undefined;
  }

  return {
    name: stripTrailingDot(record.Name),
    type: record.Type,
    ttl: record.TTL,
    values: record.ResourceRecords?.map((item) => item.Value),
    aliasTarget: record.AliasTarget,
    _: record,
  };
}

function resolveRemoveInput(recordOrName, type = DEFAULT_RECORD_TYPE) {
  if (isString(recordOrName)) {
    return { name: String(recordOrName), type };
  }

  return {
    ...recordOrName,
    type: recordOrName.type ?? DEFAULT_RECORD_TYPE,
  };
}

function hasExplicitRecordTarget({ value, values, aliasTarget }) {
  return value !== undefined || values !== undefined || aliasTarget !== undefined;
}

function formatSubdomainStackName(domain) {
  return `domain-${domain.replaceAll('.', '-')}`;
}

function buildSubdomainTemplate({ domain, target, hostedZoneId }) {
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `Create subdomain [ ${domain} ]`,
    Resources: {
      Subdomain: {
        Type: 'AWS::Route53::RecordSetGroup',
        Properties: {
          HostedZoneId: hostedZoneId,
          RecordSets: [
            {
              Name: domain,
              Type: 'A',
              AliasTarget: {
                DNSName: target,
                EvaluateTargetHealth: false,
                HostedZoneId: CLOUDFRONT_HOSTED_ZONE_ID,
              },
            },
          ],
        },
      },
    },
  };
}

export class Route53 {
  constructor(sdkOrConfig, passedOptions) {
    const { sdk, options, cloudformation } = resolveServiceInput({
      defaultSdk: DefaultRoute53Sdk,
      clientKey: 'Route53',
      sdkOrConfig,
      passedOptions,
      defaultOptions: DEFAULT_CLIENT_OPTIONS,
    });

    this.sdk = sdk;
    this.options = options;
    this.client = new sdk.Route53(options);
    this.cloudformation = resolveCloudFormationInstance({
      cloudformation,
      sdk,
      clientOptions: options,
    });
  }

  async getHostedZone(domain) {
    const { HostedZones = [] } = await this.client.listHostedZones({
      MaxItems: MAX_HOSTED_ZONES,
    });

    const zone = HostedZones.find(matchesHostedZone(domain));
    return formatHostedZone(zone);
  }

  async getHostedZoneID(domain) {
    const zone = await this.getHostedZone(domain);
    return zone?.id;
  }

  async resolveHostedZoneId({ hostedZoneId, domain, name }) {
    if (hostedZoneId) {
      return hostedZoneId;
    }

    const zoneDomain = domain ?? extractTopLevelDomain(name);
    const resolvedId = await this.getHostedZoneID(zoneDomain);

    if (!resolvedId) {
      throw new Error(`Route53: hosted zone not found for domain [ ${zoneDomain} ]`);
    }

    return resolvedId;
  }

  async listRecords(domainOrOptions) {
    const options = isString(domainOrOptions)
      ? { domain: extractTopLevelDomain(domainOrOptions) }
      : domainOrOptions;
    const hostedZoneId = await this.resolveHostedZoneId(options);

    const { ResourceRecordSets = [] } = await this.client.listResourceRecordSets({
      HostedZoneId: hostedZoneId,
    });

    return ResourceRecordSets.map(formatRecordSet);
  }

  async getRecord(name, type = DEFAULT_RECORD_TYPE) {
    const hostedZoneId = await this.resolveHostedZoneId({ name });
    const { ResourceRecordSets = [] } = await this.client.listResourceRecordSets({
      HostedZoneId: hostedZoneId,
      StartRecordName: name,
      StartRecordType: type,
    });

    const record = ResourceRecordSets.find(matchesRecordSet(name, type));
    return formatRecordSet(record);
  }

  async hasRecord(name, type = DEFAULT_RECORD_TYPE) {
    const record = await this.getRecord(name, type);
    return record !== undefined;
  }

  async changeRecord(action, parameters) {
    const hostedZoneId = await this.resolveHostedZoneId(parameters);
    const recordSet = parameters.resourceRecordSet ?? buildResourceRecordSet(parameters);

    return this.client.changeResourceRecordSets({
      HostedZoneId: hostedZoneId,
      ChangeBatch: buildChangeBatch(action, recordSet),
    });
  }

  async addRecord(parameters) {
    return this.changeRecord('CREATE', parameters);
  }

  async editRecord(parameters) {
    return this.changeRecord('UPSERT', parameters);
  }

  async removeRecord(recordOrName, type) {
    const parameters = resolveRemoveInput(recordOrName, type);

    if (hasExplicitRecordTarget(parameters)) {
      return this.changeRecord('DELETE', parameters);
    }

    const existing = await this.getRecord(parameters.name, parameters.type);
    if (!existing) {
      return undefined;
    }

    return this.changeRecord('DELETE', {
      ...parameters,
      resourceRecordSet: existing._,
    });
  }

  async addSubdomain(domain, target) {
    if (!this.cloudformation) {
      throw new Error('Route53.addSubdomain requires a configured CloudFormation instance');
    }

    const rootDomain = extractTopLevelDomain(domain);
    const hostedZoneId = await this.getHostedZoneID(rootDomain);
    const stackName = formatSubdomainStackName(domain);
    const template = buildSubdomainTemplate({ domain, target, hostedZoneId });

    return this.cloudformation.deployStack(stackName, template);
  }

  async removeSubdomain(domain) {
    if (!this.cloudformation) {
      throw new Error('Route53.removeSubdomain requires a configured CloudFormation instance');
    }

    const stackName = formatSubdomainStackName(domain);
    return this.cloudformation.deleteStack(stackName);
  }
}
