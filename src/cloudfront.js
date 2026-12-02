import { randomUUID } from 'node:crypto';
import * as DefaultCloudFrontSdk from '@aws-sdk/client-cloudfront';
import { httpStatus, isString, resolveServiceInput } from './helpers/index.js';

const DEFAULT_CLIENT_OPTIONS = { region: 'us-east-1' };
const DEFAULT_INVALIDATION_PATHS = ['/*'];

function formatDistribution(distribution) {
  if (!distribution) {
    return undefined;
  }

  return {
    id: distribution.Id,
    arn: distribution.ARN,
    name: distribution.Comment,
    status: distribution.Status?.toLowerCase(),
    aliases: distribution.Aliases?.Items ?? [],
    _: distribution,
  };
}

function matchesDomainAlias(domain) {
  return (distribution) => distribution.aliases.includes(domain);
}

function hasNextPage(distributionList) {
  return distributionList?.IsTruncated !== false && Boolean(distributionList?.NextMarker);
}

function buildInvalidationRequest({ distributionId, paths, callerReference }) {
  return {
    DistributionId: distributionId,
    InvalidationBatch: {
      CallerReference: String(callerReference ?? randomUUID()),
      Paths: {
        Items: paths,
        Quantity: paths.length,
      },
    },
  };
}

function verifyStatus({ metadata, expectedStatus, context }) {
  const status = httpStatus({ $metadata: metadata });
  if (status !== null && status !== expectedStatus) {
    throw new Error(`${context}: unexpected status [ ${status} ]`);
  }
}

export class CloudFront {
  constructor(sdkOrConfig, passedOptions) {
    const { sdk, options } = resolveServiceInput({
      defaultSdk: DefaultCloudFrontSdk,
      clientKey: 'CloudFront',
      sdkOrConfig,
      passedOptions,
      defaultOptions: DEFAULT_CLIENT_OPTIONS,
    });
    const { createCallerReference = randomUUID, ...clientOptions } = options;

    this.sdk = sdk;
    this.options = clientOptions;
    this.createCallerReference = createCallerReference;
    this.client = new sdk.CloudFront(clientOptions);
  }

  async collectDistributions({ marker, items = [] } = {}) {
    const parameters = marker ? { Marker: marker } : {};
    const { $metadata, DistributionList } = await this.client.listDistributions(parameters);
    verifyStatus({
      metadata: $metadata,
      expectedStatus: 200,
      context: 'CloudFront.listDistributions',
    });

    const pageItems = (DistributionList?.Items ?? []).map(formatDistribution);
    const accumulated = [...items, ...pageItems];

    if (hasNextPage(DistributionList)) {
      return this.collectDistributions({
        marker: DistributionList.NextMarker,
        items: accumulated,
      });
    }

    return accumulated;
  }

  async listDistributions() {
    return this.collectDistributions();
  }

  async getDistribution(domain) {
    const distributions = await this.listDistributions();
    return distributions.find(matchesDomainAlias(domain));
  }

  async getDistributionForDomain(domain) {
    return this.getDistribution(domain);
  }

  async resolveDistributionId({ distributionId, domain }) {
    if (distributionId) {
      return distributionId;
    }

    const distribution = await this.getDistribution(domain);
    if (!distribution) {
      throw new Error(`CloudFront: distribution not found for domain [ ${domain} ]`);
    }

    return distribution.id;
  }

  async invalidatePaths(domainOrParameters, maybePaths) {
    const parameters = isString(domainOrParameters)
      ? { domain: String(domainOrParameters), paths: maybePaths }
      : domainOrParameters;

    const paths = parameters.paths ?? DEFAULT_INVALIDATION_PATHS;
    const distributionId = await this.resolveDistributionId(parameters);
    const callerReference = parameters.callerReference ?? this.createCallerReference();

    const { $metadata, Invalidation } = await this.client.createInvalidation(
      buildInvalidationRequest({ distributionId, paths, callerReference })
    );
    verifyStatus({
      metadata: $metadata,
      expectedStatus: 201,
      context: 'CloudFront.invalidatePaths',
    });

    return {
      id: Invalidation?.Id,
      status: Invalidation?.Status,
      distributionId,
      _: Invalidation,
    };
  }
}
