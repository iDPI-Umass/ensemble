import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import * as S3Sdk from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { Ensemble } from '../src/index.js';

const s3Mock = mockClient(S3Sdk.S3Client);

function createHttpError(statusCode, message = 'S3 Error') {
  const error = new Error(message);
  error.$metadata = { httpStatusCode: statusCode };
  return error;
}

describe('Ensemble.S3', () => {
  let s3;

  beforeEach(() => {
    s3Mock.reset();
    s3 = new Ensemble.S3(S3Sdk, { region: 'us-east-1' });
  });

  describe('constructor forms', () => {
    it('supports default SDK fallback, region overrides, and WHEN_REQUIRED checksum calculation', async () => {
      const defaultS3 = new Ensemble.S3();
      assert.equal(defaultS3.sdk, S3Sdk);
      assert.deepEqual(defaultS3.options, {
        region: 'us-east-1',
        requestChecksumCalculation: 'WHEN_REQUIRED',
      });

      const regionalS3 = new Ensemble.S3({ region: 'us-west-2' });
      assert.equal(regionalS3.sdk, S3Sdk);
      assert.deepEqual(regionalS3.options, {
        region: 'us-west-2',
        requestChecksumCalculation: 'WHEN_REQUIRED',
      });

      const wrappedS3 = new Ensemble.S3({
        sdk: S3Sdk,
        options: { region: 'eu-west-1' },
      });
      assert.equal(wrappedS3.sdk, S3Sdk);
      assert.deepEqual(wrappedS3.options, {
        region: 'eu-west-1',
        requestChecksumCalculation: 'WHEN_REQUIRED',
      });

      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'default-sdk-bucket' }).resolves({});
      assert.equal(await defaultS3.hasBucket('default-sdk-bucket'), true);
    });
  });

  describe('bucket operations', () => {
    it('returns the bucket ARN', () => {
      assert.equal(s3.getBucketARN('my-bucket'), 'arn:aws:s3:::my-bucket');
    });

    it('hasBucket returns true when headBucket succeeds', async () => {
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'existing-bucket' }).resolves({});

      const exists = await s3.hasBucket('existing-bucket');
      assert.equal(exists, true);
    });

    it('hasBucket returns false on 404 or 403 and rethrows unexpected errors', async () => {
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'missing-404' }).rejects(createHttpError(404));
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'missing-403' }).rejects(createHttpError(403));
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'broken-500' }).rejects(createHttpError(500, 'Internal Error'));

      assert.equal(await s3.hasBucket('missing-404'), false);
      assert.equal(await s3.hasBucket('missing-403'), false);
      await assert.rejects(() => s3.hasBucket('broken-500'), /Internal Error/);
    });

    it('putBucket creates a bucket only when it does not exist', async () => {
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'new-bucket' }).rejects(createHttpError(404));
      s3Mock.on(S3Sdk.CreateBucketCommand, { Bucket: 'new-bucket' }).resolves({ Location: '/new-bucket' });

      await s3.putBucket('new-bucket');
      assert.equal(s3Mock.commandCalls(S3Sdk.CreateBucketCommand).length, 1);

      s3Mock.reset();
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'existing-bucket' }).resolves({});

      await s3.putBucket('existing-bucket');
      assert.equal(s3Mock.commandCalls(S3Sdk.CreateBucketCommand).length, 0);
    });

    it('deleteBucket deletes a bucket only when it exists', async () => {
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'existing-bucket' }).resolves({});
      s3Mock.on(S3Sdk.DeleteBucketCommand, { Bucket: 'existing-bucket' }).resolves({});

      await s3.deleteBucket('existing-bucket');
      assert.equal(s3Mock.commandCalls(S3Sdk.DeleteBucketCommand).length, 1);

      s3Mock.reset();
      s3Mock.on(S3Sdk.HeadBucketCommand, { Bucket: 'missing-bucket' }).rejects(createHttpError(404));

      await s3.deleteBucket('missing-bucket');
      assert.equal(s3Mock.commandCalls(S3Sdk.DeleteBucketCommand).length, 0);
    });
  });

  describe('bucket configuration operations', () => {
    it('manages bucket lifecycle configuration', async () => {
      const rules = { Rules: [{ ID: 'expire', Status: 'Enabled' }] };
      s3Mock.on(S3Sdk.GetBucketLifecycleConfigurationCommand).resolves(rules);
      s3Mock.on(S3Sdk.PutBucketLifecycleConfigurationCommand).resolves({});
      s3Mock.on(S3Sdk.DeleteBucketLifecycleCommand).resolves({});

      const fetched = await s3.getBucketLifecycle('my-bucket');
      assert.deepEqual(fetched.Rules, rules.Rules);

      await s3.putBucketLifecycle('my-bucket', rules);
      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.PutBucketLifecycleConfigurationCommand)[0].args[0].input,
        { Bucket: 'my-bucket', LifecycleConfiguration: rules }
      );

      await s3.deleteBucketLifecycle('my-bucket');
      assert.equal(s3Mock.commandCalls(S3Sdk.DeleteBucketLifecycleCommand).length, 1);
    });

    it('manages bucket policy and public access block', async () => {
      const policy = { Version: '2012-10-17', Statement: [] };
      s3Mock.on(S3Sdk.PutBucketPolicyCommand).resolves({});
      s3Mock.on(S3Sdk.DeleteBucketPolicyCommand).resolves({});
      s3Mock.on(S3Sdk.DeletePublicAccessBlockCommand).resolves({});

      await s3.putBucketPolicy('my-bucket', policy);
      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.PutBucketPolicyCommand)[0].args[0].input,
        { Bucket: 'my-bucket', Policy: JSON.stringify(policy) }
      );

      await s3.deleteBucketPolicy('my-bucket');
      assert.equal(s3Mock.commandCalls(S3Sdk.DeleteBucketPolicyCommand).length, 1);

      await s3.deletePublicAccessBlock('my-bucket');
      assert.equal(s3Mock.commandCalls(S3Sdk.DeletePublicAccessBlockCommand).length, 1);
    });

    it('configures website hosting, redirects, and CORS', async () => {
      s3Mock.on(S3Sdk.PutBucketWebsiteCommand).resolves({});
      s3Mock.on(S3Sdk.DeleteBucketWebsiteCommand).resolves({});
      s3Mock.on(S3Sdk.PutBucketCorsCommand).resolves({});

      await s3.putBucketWebsite('my-bucket', { index: 'home.html', error: '404.html' });
      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.PutBucketWebsiteCommand)[0].args[0].input,
        {
          Bucket: 'my-bucket',
          WebsiteConfiguration: {
            IndexDocument: { Suffix: 'home.html' },
            ErrorDocument: { Key: '404.html' },
          },
        }
      );

      await s3.putBucketRedirect('my-bucket', 'example.com');
      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.PutBucketWebsiteCommand)[1].args[0].input,
        {
          Bucket: 'my-bucket',
          WebsiteConfiguration: {
            RedirectAllRequestsTo: { HostName: 'example.com' },
          },
        }
      );

      await s3.deleteBucketWebsite('my-bucket');
      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.DeleteBucketWebsiteCommand)[0].args[0].input,
        { Bucket: 'my-bucket' }
      );

      const corsInput = { Bucket: 'my-bucket', CORSConfiguration: { CORSRules: [] } };
      await s3.putCORSConfig(corsInput);
      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.PutBucketCorsCommand)[0].args[0].input,
        corsInput
      );
    });
  });

  describe('object operations', () => {
    it('headObject and hasObject check object metadata and handle missing keys', async () => {
      s3Mock.on(S3Sdk.HeadObjectCommand, { Bucket: 'my-bucket', Key: 'found.txt' }).resolves({
        ContentLength: 12,
      });
      s3Mock.on(S3Sdk.HeadObjectCommand, { Bucket: 'my-bucket', Key: 'missing.txt' }).rejects(
        createHttpError(404)
      );

      const metadata = await s3.headObject('my-bucket', 'found.txt');
      assert.equal(metadata.ContentLength, 12);
      assert.equal(await s3.hasObject('my-bucket', 'found.txt'), true);

      assert.equal(await s3.headObject('my-bucket', 'missing.txt'), null);
      assert.equal(await s3.hasObject('my-bucket', 'missing.txt'), false);
    });

    it('getObject reads string or stream bodies and strips ETag quotes', async () => {
      s3Mock.on(S3Sdk.GetObjectCommand, { Bucket: 'my-bucket', Key: 'hello.txt' }).resolves({
        Key: 'hello.txt',
        ETag: '"abc123etag"',
        Body: 'hello world',
      });

      const textResult = await s3.getObject('my-bucket', 'hello.txt');
      assert.deepEqual(textResult, {
        key: 'hello.txt',
        hash: 'abc123etag',
        content: 'hello world',
      });

      const binaryStream = Readable.from([ Uint8Array.from([1, 2]), Uint8Array.from([3, 4]) ]);
      s3Mock.on(S3Sdk.GetObjectCommand, { Bucket: 'my-bucket', Key: 'data.bin' }).resolves({
        Key: 'data.bin',
        ETag: '"bin999"',
        Body: binaryStream,
      });

      const binaryResult = await s3.getObject('my-bucket', 'data.bin');
      assert.deepEqual(binaryResult, {
        key: 'data.bin',
        hash: 'bin999',
        content: Uint8Array.from([1, 2, 3, 4]),
      });

      s3Mock.on(S3Sdk.GetObjectCommand, { Bucket: 'my-bucket', Key: 'missing.txt' }).rejects(
        createHttpError(404)
      );
      assert.equal(await s3.getObject('my-bucket', 'missing.txt'), null);
    });

    it('putObject infers ContentType from key and accepts named fields', async () => {
      s3Mock.on(S3Sdk.PutObjectCommand).resolves({});

      await s3.putObject({
        bucket: 'my-bucket',
        key: 'assets/index.html',
        body: '<h1>Hello</h1>',
      });

      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.PutObjectCommand)[0].args[0].input,
        {
          Bucket: 'my-bucket',
          Key: 'assets/index.html',
          Body: '<h1>Hello</h1>',
          ContentType: 'text/html',
        }
      );
    });

    it('putObject accepts content alias and optional CacheControl, ContentMD5, encoding, disposition, and metadata headers', async () => {
      s3Mock.on(S3Sdk.PutObjectCommand).resolves({});

      await s3.putObject({
        name: 'my-bucket',
        key: 'assets/app.js',
        content: 'console.log(1);',
        contentType: 'application/javascript',
        cacheControl: 'max-age=60, s-maxage=31536000',
        contentMD5: '1B2M2Y8AsgTpgAmY7PhCfg==',
        contentEncoding: 'gzip',
        contentDisposition: 'inline',
        metadata: { revision: 'abc123' },
      });

      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.PutObjectCommand)[0].args[0].input,
        {
          Bucket: 'my-bucket',
          Key: 'assets/app.js',
          Body: 'console.log(1);',
          ContentType: 'application/javascript',
          CacheControl: 'max-age=60, s-maxage=31536000',
          ContentMD5: '1B2M2Y8AsgTpgAmY7PhCfg==',
          ContentEncoding: 'gzip',
          ContentDisposition: 'inline',
          Metadata: { revision: 'abc123' },
        }
      );
    });

    it('deleteObject checks existence before deleting', async () => {
      s3Mock.on(S3Sdk.HeadObjectCommand, { Bucket: 'my-bucket', Key: 'exists.txt' }).resolves({});
      s3Mock.on(S3Sdk.DeleteObjectCommand).resolves({});

      await s3.deleteObject('my-bucket', 'exists.txt');
      assert.equal(s3Mock.commandCalls(S3Sdk.DeleteObjectCommand).length, 1);

      s3Mock.reset();
      s3Mock.on(S3Sdk.HeadObjectCommand, { Bucket: 'my-bucket', Key: 'missing.txt' }).rejects(
        createHttpError(404)
      );

      await s3.deleteObject('my-bucket', 'missing.txt');
      assert.equal(s3Mock.commandCalls(S3Sdk.DeleteObjectCommand).length, 0);
    });

    it('listObjects paginates across continuation tokens and deleteDirectory batches deletions', async () => {
      s3Mock
        .on(S3Sdk.ListObjectsV2Command, { Bucket: 'my-bucket', Prefix: 'logs/', MaxKeys: 1000 })
        .resolves({
          IsTruncated: true,
          Contents: [{ Key: 'logs/1.txt' }, { Key: 'logs/2.txt' }],
          NextContinuationToken: 'token-2',
        })
        .on(S3Sdk.ListObjectsV2Command, {
          Bucket: 'my-bucket',
          Prefix: 'logs/',
          MaxKeys: 1000,
          ContinuationToken: 'token-2',
        })
        .resolves({
          IsTruncated: false,
          Contents: [{ Key: 'logs/3.txt' }],
        });

      s3Mock.on(S3Sdk.DeleteObjectsCommand).resolves({});

      await s3.deleteDirectory('my-bucket', 'logs/');

      assert.deepEqual(
        s3Mock.commandCalls(S3Sdk.DeleteObjectsCommand)[0].args[0].input,
        {
          Bucket: 'my-bucket',
          Delete: {
            Objects: [{ Key: 'logs/1.txt' }, { Key: 'logs/2.txt' }, { Key: 'logs/3.txt' }],
            Quiet: true,
          },
        }
      );
    });

    it('getUploadURL constructs PutObjectCommand and delegates to presigner', async () => {
      let capturedClient;
      let capturedCommand;

      const url = await s3.getUploadURL({
        bucket: 'my-bucket',
        key: 'uploads/photo.png',
        contentType: 'image/png',
        signUrl: async (client, command) => {
          capturedClient = client;
          capturedCommand = command;
          return 'https://s3.amazonaws.com/signed-url';
        },
      });

      assert.equal(url, 'https://s3.amazonaws.com/signed-url');
      assert.equal(capturedClient, s3.client);
      assert.ok(capturedCommand instanceof S3Sdk.PutObjectCommand);
      assert.deepEqual(capturedCommand.input, {
        Bucket: 'my-bucket',
        Key: 'uploads/photo.png',
        ContentType: 'image/png',
      });
    });
  });
});
