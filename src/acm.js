import * as DefaultACMSdk from '@aws-sdk/client-acm';
import { CloudFormation } from './cloudformation.js';
import { extractTopLevelDomain, Route53 } from './route53.js';
import { httpStatus, isString, resolveServiceInput } from './helpers/index.js';

const DEFAULT_CLIENT_OPTIONS = { region: 'us-east-1' };
const ISSUED_STATUS = 'ISSUED';
const DNS_VALIDATION_METHOD = 'DNS';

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

function resolveRoute53Instance({ route53, sdk, clientOptions, cloudformation }) {
  if (route53 === null) {
    return undefined;
  }

  if (typeof route53?.getHostedZoneID === 'function') {
    return route53;
  }

  const route53Options = { ...clientOptions, cloudformation };

  if (route53?.Route53) {
    return new Route53(route53, route53Options);
  }

  if (sdk?.Route53) {
    return new Route53(sdk, route53Options);
  }

  return new Route53(undefined, route53Options);
}

export function normalizeHostedZoneId(hostedZoneId = '') {
  return hostedZoneId.replace(/^\/hostedzone\//, '');
}

function matchesDomain(domain) {
  return ({ DomainName }) => DomainName === domain;
}

function formatCertificate(certificate) {
  if (!certificate) {
    return undefined;
  }

  return {
    arn: certificate.CertificateArn,
    _: certificate,
  };
}

function formatCertificateDetail(certificate) {
  if (!certificate) {
    return undefined;
  }

  const validationRecords = (certificate.DomainValidationOptions ?? [])
    .map((option) => option.ResourceRecord)
    .filter(Boolean);

  return {
    arn: certificate.CertificateArn,
    domain: certificate.DomainName,
    status: certificate.Status,
    validationRecords,
    _: certificate,
  };
}

function verifyResponseStatus(metadata) {
  const status = httpStatus({ $metadata: metadata });
  if (status !== null && status !== 200) {
    throw new Error(`ACM.getCertificate: unexpected status [ ${status} ]`);
  }
}

function resolveCertificateInput(domainOrOptions) {
  if (isString(domainOrOptions)) {
    return { domain: String(domainOrOptions) };
  }

  return domainOrOptions;
}

function buildRequestCertificateParameters({
  domain,
  alternativeNames,
  validationMethod = DNS_VALIDATION_METHOD,
}) {
  const parameters = {
    DomainName: domain,
    ValidationMethod: validationMethod,
  };

  if (alternativeNames?.length > 0) {
    parameters.SubjectAlternativeNames = alternativeNames;
  }

  return parameters;
}

function formatCertificateStackName(domain) {
  return `certificate-${domain.replaceAll('.', '-').replaceAll('*', 'wildcard')}`;
}

function buildCertificateTemplate({ domain, alternativeNames = [], hostedZoneId }) {
  const normalizedZoneId = normalizeHostedZoneId(hostedZoneId);
  const allDomains = [domain, ...alternativeNames];

  const properties = {
    DomainName: domain,
    ValidationMethod: DNS_VALIDATION_METHOD,
    DomainValidationOptions: allDomains.map((domainName) => ({
      DomainName: domainName,
      HostedZoneId: normalizedZoneId,
    })),
  };

  if (alternativeNames.length > 0) {
    properties.SubjectAlternativeNames = alternativeNames;
  }

  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `Create ACM certificate [ ${domain} ]`,
    Resources: {
      Certificate: {
        Type: 'AWS::CertificateManager::Certificate',
        Properties: properties,
      },
    },
    Outputs: {
      CertificateArn: {
        Value: { Ref: 'Certificate' },
      },
    },
  };
}

export class ACM {
  constructor(sdkOrConfig, passedOptions) {
    const { sdk, options, cloudformation, route53 } = resolveServiceInput({
      defaultSdk: DefaultACMSdk,
      clientKey: 'ACM',
      sdkOrConfig,
      passedOptions,
      defaultOptions: DEFAULT_CLIENT_OPTIONS,
    });

    this.sdk = sdk;
    this.options = options;
    this.client = new sdk.ACM(options);
    this.cloudformation = resolveCloudFormationInstance({
      cloudformation,
      sdk,
      clientOptions: options,
    });
    this.route53 = resolveRoute53Instance({
      route53,
      sdk,
      clientOptions: options,
      cloudformation: this.cloudformation,
    });
  }

  async getCertificate(domain) {
    const {
      $metadata,
      CertificateSummaryList = [],
    } = await this.client.listCertificates({
      CertificateStatuses: [ISSUED_STATUS],
    });

    verifyResponseStatus($metadata);

    const certificate = CertificateSummaryList.find(matchesDomain(domain));
    return formatCertificate(certificate);
  }

  async hasCertificate(domain) {
    const certificate = await this.getCertificate(domain);
    return certificate !== undefined;
  }

  async getCertificateARN(domain) {
    const certificate = await this.getCertificate(domain);
    return certificate?.arn;
  }

  async describeCertificate(certificateArn) {
    const { Certificate } = await this.client.describeCertificate({
      CertificateArn: certificateArn,
    });

    return formatCertificateDetail(Certificate);
  }

  async requestCertificate(domainOrOptions) {
    const parameters = buildRequestCertificateParameters(
      resolveCertificateInput(domainOrOptions)
    );
    const { CertificateArn } = await this.client.requestCertificate(parameters);
    return CertificateArn;
  }

  async deleteCertificate(arnOrDomain) {
    const certificateArn = arnOrDomain.startsWith('arn:aws:acm:')
      ? arnOrDomain
      : await this.getCertificateARN(arnOrDomain);

    if (!certificateArn) {
      return undefined;
    }

    return this.client.deleteCertificate({ CertificateArn: certificateArn });
  }

  async resolveHostedZoneId({ hostedZoneId, domain }) {
    if (hostedZoneId) {
      return normalizeHostedZoneId(hostedZoneId);
    }

    if (!this.route53) {
      throw new Error(
        'ACM.addCertificate requires either hostedZoneId or a configured Route53 instance'
      );
    }

    const rootDomain = extractTopLevelDomain(domain);
    const zoneId = await this.route53.getHostedZoneID(rootDomain);

    if (!zoneId) {
      throw new Error(`ACM.addCertificate: hosted zone not found for [ ${rootDomain} ]`);
    }

    return normalizeHostedZoneId(zoneId);
  }

  async addCertificate(domainOrOptions) {
    if (!this.cloudformation) {
      throw new Error('ACM.addCertificate requires a configured CloudFormation instance');
    }

    const options = resolveCertificateInput(domainOrOptions);
    const hostedZoneId = await this.resolveHostedZoneId(options);
    const stackName = formatCertificateStackName(options.domain);
    const template = buildCertificateTemplate({
      domain: options.domain,
      alternativeNames: options.alternativeNames,
      hostedZoneId,
    });

    return this.cloudformation.deployStack(stackName, template);
  }

  async removeCertificate(domain) {
    if (!this.cloudformation) {
      throw new Error('ACM.removeCertificate requires a configured CloudFormation instance');
    }

    const stackName = formatCertificateStackName(domain);
    return this.cloudformation.deleteStack(stackName);
  }
}
