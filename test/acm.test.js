import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as ACMSdk from '@aws-sdk/client-acm';
import * as Route53Sdk from '@aws-sdk/client-route-53';
import * as CloudFormationSdk from '@aws-sdk/client-cloudformation';
import { mockClient } from 'aws-sdk-client-mock';
import { Ensemble, normalizeHostedZoneId } from '../src/index.js';

const acmMock = mockClient(ACMSdk.ACMClient);
const route53Mock = mockClient(Route53Sdk.Route53Client);
const cfMock = mockClient(CloudFormationSdk.CloudFormationClient);

describe('Ensemble.ACM', () => {
  let acm;
  let route53;
  let cloudformation;

  beforeEach(() => {
    acmMock.reset();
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
    acm = new Ensemble.ACM(ACMSdk, {
      region: 'us-east-1',
      cloudformation,
      route53,
    });
  });

  it('supports default SDK fallback, default CloudFormation/Route53 wiring, and normalizeHostedZoneId export', async () => {
    assert.equal(normalizeHostedZoneId('/hostedzone/Z12345'), 'Z12345');

    const defaultAcm = new Ensemble.ACM();
    assert.equal(defaultAcm.sdk, ACMSdk);
    assert.deepEqual(defaultAcm.options, { region: 'us-east-1' });
    assert.ok(defaultAcm.cloudformation instanceof Ensemble.CloudFormation);
    assert.ok(defaultAcm.route53 instanceof Ensemble.Route53);

    const regionalAcm = new Ensemble.ACM({ region: 'us-west-2' });
    assert.deepEqual(regionalAcm.options, { region: 'us-west-2' });

    acmMock.on(ACMSdk.ListCertificatesCommand).resolves({
      $metadata: { httpStatusCode: 200 },
      CertificateSummaryList: [],
    });
    assert.equal(await defaultAcm.hasCertificate('example.com'), false);
  });

  it('retrieves certificate, ARN, and existence for an issued domain', async () => {
    const rawCertificate = {
      DomainName: 'example.com',
      CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc-123',
    };

    acmMock.on(ACMSdk.ListCertificatesCommand, { CertificateStatuses: ['ISSUED'] }).resolves({
      $metadata: { httpStatusCode: 200 },
      CertificateSummaryList: [
        { DomainName: 'other.com', CertificateArn: 'arn:other' },
        rawCertificate,
      ],
    });

    const cert = await acm.getCertificate('example.com');
    assert.deepEqual(cert, {
      arn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc-123',
      _: rawCertificate,
    });

    assert.equal(await acm.hasCertificate('example.com'), true);
    assert.equal(
      await acm.getCertificateARN('example.com'),
      'arn:aws:acm:us-east-1:123456789012:certificate/abc-123'
    );
  });

  it('returns undefined / false when no matching certificate exists', async () => {
    acmMock.on(ACMSdk.ListCertificatesCommand).resolves({
      $metadata: { httpStatusCode: 200 },
      CertificateSummaryList: [{ DomainName: 'other.com', CertificateArn: 'arn:other' }],
    });

    assert.equal(await acm.getCertificate('missing.com'), undefined);
    assert.equal(await acm.hasCertificate('missing.com'), false);
    assert.equal(await acm.getCertificateARN('missing.com'), undefined);
  });

  it('throws on unexpected HTTP status code', async () => {
    acmMock.on(ACMSdk.ListCertificatesCommand).resolves({
      $metadata: { httpStatusCode: 500 },
      CertificateSummaryList: [],
    });

    await assert.rejects(
      () => acm.getCertificate('example.com'),
      /ACM\.getCertificate: unexpected status \[ 500 \]/
    );
  });

  it('requests, describes, and deletes certificates via the ACM SDK', async () => {
    const certArn = 'arn:aws:acm:us-east-1:123456789012:certificate/req-1';

    acmMock.on(ACMSdk.RequestCertificateCommand).resolves({
      CertificateArn: certArn,
    });

    const returnedArn = await acm.requestCertificate({
      domain: 'app.example.com',
      alternativeNames: ['www.app.example.com'],
    });
    assert.equal(returnedArn, certArn);
    assert.deepEqual(
      acmMock.commandCalls(ACMSdk.RequestCertificateCommand)[0].args[0].input,
      {
        DomainName: 'app.example.com',
        ValidationMethod: 'DNS',
        SubjectAlternativeNames: ['www.app.example.com'],
      }
    );

    const validationRecord = {
      Name: '_abc.app.example.com.',
      Type: 'CNAME',
      Value: '_xyz.acm-validations.aws.',
    };

    acmMock.on(ACMSdk.DescribeCertificateCommand, { CertificateArn: certArn }).resolves({
      Certificate: {
        CertificateArn: certArn,
        DomainName: 'app.example.com',
        Status: 'PENDING_VALIDATION',
        DomainValidationOptions: [{ ResourceRecord: validationRecord }],
      },
    });

    const details = await acm.describeCertificate(certArn);
    assert.equal(details.status, 'PENDING_VALIDATION');
    assert.deepEqual(details.validationRecords, [validationRecord]);

    acmMock.on(ACMSdk.DeleteCertificateCommand).resolves({});
    await acm.deleteCertificate(certArn);
    assert.deepEqual(
      acmMock.commandCalls(ACMSdk.DeleteCertificateCommand)[0].args[0].input,
      { CertificateArn: certArn }
    );
  });

  it('addCertificate and removeCertificate automate Route53 DNS validation via CloudFormation', async () => {
    route53Mock.on(Route53Sdk.ListHostedZonesCommand).resolves({
      HostedZones: [{ Id: '/hostedzone/Z999888777', Name: 'example.com.' }],
    });

    cfMock
      .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'certificate-app-example-com' })
      .rejectsOnce(new Error('Does not exist'))
      .resolvesOnce({
        Stacks: [{ StackName: 'certificate-app-example-com', StackStatus: 'CREATE_COMPLETE' }],
      });

    cfMock.on(CloudFormationSdk.CreateStackCommand).resolves({});
    cfMock.on(CloudFormationSdk.DeleteStackCommand).resolves({});

    const stack = await acm.addCertificate({
      domain: 'app.example.com',
      alternativeNames: ['api.example.com'],
    });
    assert.equal(stack.status, 'CREATE_COMPLETE');

    const createCall = cfMock.commandCalls(CloudFormationSdk.CreateStackCommand)[0].args[0].input;
    assert.equal(createCall.StackName, 'certificate-app-example-com');
    assert.deepEqual(JSON.parse(createCall.TemplateBody), {
      AWSTemplateFormatVersion: '2010-09-09',
      Description: 'Create ACM certificate [ app.example.com ]',
      Resources: {
        Certificate: {
          Type: 'AWS::CertificateManager::Certificate',
          Properties: {
            DomainName: 'app.example.com',
            ValidationMethod: 'DNS',
            SubjectAlternativeNames: ['api.example.com'],
            DomainValidationOptions: [
              { DomainName: 'app.example.com', HostedZoneId: 'Z999888777' },
              { DomainName: 'api.example.com', HostedZoneId: 'Z999888777' },
            ],
          },
        },
      },
      Outputs: {
        CertificateArn: {
          Value: { Ref: 'Certificate' },
        },
      },
    });

    await acm.removeCertificate('app.example.com');
    assert.deepEqual(
      cfMock.commandCalls(CloudFormationSdk.DeleteStackCommand)[0].args[0].input,
      { StackName: 'certificate-app-example-com' }
    );
  });
});
