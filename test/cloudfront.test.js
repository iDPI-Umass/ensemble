import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as CloudFrontSdk from '@aws-sdk/client-cloudfront';
import { mockClient } from 'aws-sdk-client-mock';
import { Ensemble, CloudFront } from '../src/index.js';
import { CloudFront as SubpathCloudFront } from '../src/cloudfront.js';

const cloudfrontMock = mockClient(CloudFrontSdk.CloudFrontClient);

describe('Ensemble.CloudFront', () => {
  let cloudfront;

  beforeEach(() => {
    cloudfrontMock.reset();
    cloudfront = new Ensemble.CloudFront(CloudFrontSdk, { region: 'us-east-1' });
  });

  describe('constructor forms and exports', () => {
    it('exports CloudFront on Ensemble, as named export, and via subpath module', () => {
      assert.equal(Ensemble.CloudFront, CloudFront);
      assert.equal(SubpathCloudFront, CloudFront);
    });

    it('supports default SDK fallback and option merging across constructor forms', async () => {
      const defaultInstance = new Ensemble.CloudFront();
      assert.equal(defaultInstance.sdk, CloudFrontSdk);
      assert.deepEqual(defaultInstance.options, { region: 'us-east-1' });

      const optionsInstance = new Ensemble.CloudFront({ region: 'us-west-2' });
      assert.equal(optionsInstance.sdk, CloudFrontSdk);
      assert.deepEqual(optionsInstance.options, { region: 'us-west-2' });

      const wrappedInstance = new Ensemble.CloudFront({
        sdk: CloudFrontSdk,
        options: { region: 'eu-west-1' },
      });
      assert.equal(wrappedInstance.sdk, CloudFrontSdk);
      assert.deepEqual(wrappedInstance.options, { region: 'eu-west-1' });

      cloudfrontMock.on(CloudFrontSdk.ListDistributionsCommand).resolves({
        $metadata: { httpStatusCode: 200 },
        DistributionList: { IsTruncated: false, Items: [] },
      });

      assert.deepEqual(await defaultInstance.listDistributions(), []);
    });
  });

  describe('listDistributions and getDistribution', () => {
    it('paginates across markers and formats distributions', async () => {
      const firstRaw = {
        Id: 'EDIST111',
        ARN: 'arn:aws:cloudfront::123456789012:distribution/EDIST111',
        Comment: 'Primary web',
        Status: 'Deployed',
        Aliases: { Quantity: 2, Items: ['example.com', 'www.example.com'] },
      };
      const secondRaw = {
        Id: 'EDIST222',
        ARN: 'arn:aws:cloudfront::123456789012:distribution/EDIST222',
        Comment: 'Assets CDN',
        Status: 'InProgress',
        Aliases: { Quantity: 0 },
      };

      cloudfrontMock
        .on(CloudFrontSdk.ListDistributionsCommand, {})
        .resolvesOnce({
          $metadata: { httpStatusCode: 200 },
          DistributionList: {
            IsTruncated: true,
            NextMarker: 'page-2',
            Items: [firstRaw],
          },
        })
        .on(CloudFrontSdk.ListDistributionsCommand, { Marker: 'page-2' })
        .resolvesOnce({
          $metadata: { httpStatusCode: 200 },
          DistributionList: {
            IsTruncated: false,
            Items: [secondRaw],
          },
        });

      const distributions = await cloudfront.listDistributions();
      assert.deepEqual(distributions, [
        {
          id: 'EDIST111',
          arn: 'arn:aws:cloudfront::123456789012:distribution/EDIST111',
          name: 'Primary web',
          status: 'deployed',
          aliases: ['example.com', 'www.example.com'],
          _: firstRaw,
        },
        {
          id: 'EDIST222',
          arn: 'arn:aws:cloudfront::123456789012:distribution/EDIST222',
          name: 'Assets CDN',
          status: 'inprogress',
          aliases: [],
          _: secondRaw,
        },
      ]);
    });

    it('handles empty distribution lists where Items is undefined', async () => {
      cloudfrontMock.on(CloudFrontSdk.ListDistributionsCommand).resolves({
        $metadata: { httpStatusCode: 200 },
        DistributionList: { IsTruncated: false, Quantity: 0 },
      });

      assert.deepEqual(await cloudfront.listDistributions(), []);
      assert.equal(await cloudfront.getDistribution('example.com'), undefined);
    });

    it('finds distribution by alias via getDistribution and getDistributionForDomain', async () => {
      cloudfrontMock.on(CloudFrontSdk.ListDistributionsCommand).resolves({
        $metadata: { httpStatusCode: 200 },
        DistributionList: {
          IsTruncated: false,
          Items: [
            {
              Id: 'EDIST999',
              ARN: 'arn:aws:cloudfront::123456789012:distribution/EDIST999',
              Comment: 'Site',
              Status: 'Deployed',
              Aliases: { Quantity: 1, Items: ['app.example.com'] },
            },
          ],
        },
      });

      const found = await cloudfront.getDistribution('app.example.com');
      assert.equal(found.id, 'EDIST999');

      const foundAlias = await cloudfront.getDistributionForDomain('app.example.com');
      assert.equal(foundAlias.id, 'EDIST999');

      const missing = await cloudfront.getDistribution('other.example.com');
      assert.equal(missing, undefined);
    });

    it('throws on unexpected HTTP status from listDistributions', async () => {
      cloudfrontMock.on(CloudFrontSdk.ListDistributionsCommand).resolves({
        $metadata: { httpStatusCode: 500 },
        DistributionList: {},
      });

      await assert.rejects(
        () => cloudfront.listDistributions(),
        /CloudFront\.listDistributions: unexpected status \[ 500 \]/
      );
    });
  });

  describe('invalidatePaths', () => {
    it('resolves distribution by domain and creates an invalidation with string CallerReference', async () => {
      cloudfrontMock.on(CloudFrontSdk.ListDistributionsCommand).resolves({
        $metadata: { httpStatusCode: 200 },
        DistributionList: {
          IsTruncated: false,
          Items: [
            {
              Id: 'EDIST777',
              Status: 'Deployed',
              Aliases: { Items: ['gobo.social', 'www.gobo.social'] },
            },
          ],
        },
      });

      const rawInvalidation = {
        Id: 'I1234567890',
        Status: 'InProgress',
      };

      cloudfrontMock.on(CloudFrontSdk.CreateInvalidationCommand).resolves({
        $metadata: { httpStatusCode: 201 },
        Invalidation: rawInvalidation,
      });

      const result = await cloudfront.invalidatePaths({
        domain: 'www.gobo.social',
        paths: ['/*'],
      });

      assert.deepEqual(result, {
        id: 'I1234567890',
        status: 'InProgress',
        distributionId: 'EDIST777',
        _: rawInvalidation,
      });

      const callInput =
        cloudfrontMock.commandCalls(CloudFrontSdk.CreateInvalidationCommand)[0].args[0].input;
      assert.equal(callInput.DistributionId, 'EDIST777');
      assert.equal(typeof callInput.InvalidationBatch.CallerReference, 'string');
      assert.ok(callInput.InvalidationBatch.CallerReference.length > 0);
      assert.deepEqual(callInput.InvalidationBatch.Paths, {
        Items: ['/*'],
        Quantity: 1,
      });
    });

    it('supports (domain, paths) positional form, explicit distributionId, and numeric callerReference coercion', async () => {
      cloudfrontMock.on(CloudFrontSdk.ListDistributionsCommand).resolves({
        $metadata: { httpStatusCode: 200 },
        DistributionList: {
          IsTruncated: false,
          Items: [
            {
              Id: 'EDIST555',
              Status: 'Deployed',
              Aliases: { Items: ['example.org'] },
            },
          ],
        },
      });

      cloudfrontMock.on(CloudFrontSdk.CreateInvalidationCommand).resolves({
        $metadata: { httpStatusCode: 201 },
        Invalidation: { Id: 'INV1', Status: 'InProgress' },
      });

      await cloudfront.invalidatePaths('example.org');
      const firstInput =
        cloudfrontMock.commandCalls(CloudFrontSdk.CreateInvalidationCommand)[0].args[0].input;
      assert.equal(firstInput.DistributionId, 'EDIST555');
      assert.deepEqual(firstInput.InvalidationBatch.Paths, {
        Items: ['/*'],
        Quantity: 1,
      });

      await cloudfront.invalidatePaths('example.org', ['/index.html', '/app.js']);
      const secondInput =
        cloudfrontMock.commandCalls(CloudFrontSdk.CreateInvalidationCommand)[1].args[0].input;
      assert.deepEqual(secondInput.InvalidationBatch.Paths, {
        Items: ['/index.html', '/app.js'],
        Quantity: 2,
      });

      cloudfrontMock.resetHistory();
      await cloudfront.invalidatePaths({
        distributionId: 'EDIRECT1',
        paths: ['/feed.json'],
        callerReference: 1700000000000,
      });

      assert.equal(
        cloudfrontMock.commandCalls(CloudFrontSdk.ListDistributionsCommand).length,
        0
      );
      const thirdInput =
        cloudfrontMock.commandCalls(CloudFrontSdk.CreateInvalidationCommand)[0].args[0].input;
      assert.equal(thirdInput.DistributionId, 'EDIRECT1');
      assert.equal(thirdInput.InvalidationBatch.CallerReference, '1700000000000');
    });

    it('throws a clear error when no distribution matches the domain', async () => {
      cloudfrontMock.on(CloudFrontSdk.ListDistributionsCommand).resolves({
        $metadata: { httpStatusCode: 200 },
        DistributionList: { IsTruncated: false, Items: [] },
      });

      await assert.rejects(
        () => cloudfront.invalidatePaths({ domain: 'missing.example.com', paths: ['/*'] }),
        /CloudFront: distribution not found for domain \[ missing\.example\.com \]/
      );
    });

    it('throws on unexpected HTTP status from createInvalidation', async () => {
      cloudfrontMock.on(CloudFrontSdk.CreateInvalidationCommand).resolves({
        $metadata: { httpStatusCode: 500 },
        Invalidation: {},
      });

      await assert.rejects(
        () => cloudfront.invalidatePaths({ distributionId: 'EDIST1', paths: ['/*'] }),
        /CloudFront\.invalidatePaths: unexpected status \[ 500 \]/
      );
    });
  });
});
