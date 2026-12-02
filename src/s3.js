import * as DefaultS3Sdk from '@aws-sdk/client-s3';
import {
  contentTypeFromPath,
  partition,
  readBodyContent,
  rescueNotFound,
  resolveServiceInput,
} from './helpers/index.js';

const DEFAULT_CLIENT_OPTIONS = {
  region: 'us-east-1',
  requestChecksumCalculation: 'WHEN_REQUIRED',
};
const MAX_LIST_KEYS = 1000;
const DELETE_BATCH_SIZE = 1000;

function stripQuotes(text = '') {
  return text.replace(/"/g, '');
}

function buildWebsiteConfiguration({ index = 'index.html', error = 'index.html' } = {}) {
  return {
    IndexDocument: { Suffix: index },
    ErrorDocument: { Key: error },
  };
}

function buildRedirectConfiguration(targetHost) {
  return {
    RedirectAllRequestsTo: {
      HostName: targetHost,
    },
  };
}

function buildDeletePayload(keys) {
  return {
    Objects: keys.map((key) => ({ Key: key })),
    Quiet: true,
  };
}

function buildListParameters({ bucket, prefix, continuationToken }) {
  const parameters = {
    Bucket: bucket,
    MaxKeys: MAX_LIST_KEYS,
  };

  if (prefix !== undefined && prefix !== null) {
    parameters.Prefix = prefix;
  }

  if (continuationToken !== undefined && continuationToken !== null) {
    parameters.ContinuationToken = continuationToken;
  }

  return parameters;
}

function buildPutParameters({
  bucket,
  name,
  key,
  body,
  content,
  contentType,
  cacheControl,
  contentMD5,
  contentEncoding,
  contentDisposition,
  metadata,
}) {
  const parameters = {
    Bucket: bucket ?? name,
    Key: key,
    Body: body ?? content,
    ContentType: contentType ?? contentTypeFromPath(key),
  };

  if (cacheControl !== undefined && cacheControl !== null) {
    parameters.CacheControl = cacheControl;
  }

  if (contentMD5 !== undefined && contentMD5 !== null) {
    parameters.ContentMD5 = contentMD5;
  }

  if (contentEncoding !== undefined && contentEncoding !== null) {
    parameters.ContentEncoding = contentEncoding;
  }

  if (contentDisposition !== undefined && contentDisposition !== null) {
    parameters.ContentDisposition = contentDisposition;
  }

  if (metadata !== undefined && metadata !== null) {
    parameters.Metadata = metadata;
  }

  return parameters;
}

function buildUploadCommandParameters({ bucket, name, key, contentType }) {
  const parameters = {
    Bucket: bucket ?? name,
    Key: key,
  };

  if (contentType !== undefined && contentType !== null) {
    parameters.ContentType = contentType;
  }

  return parameters;
}

async function formatObjectRecord(key, response) {
  return {
    key,
    hash: stripQuotes(response.ETag),
    content: await readBodyContent(response.Body),
  };
}

export class S3 {
  constructor(sdkOrConfig, passedOptions) {
    const { sdk, options } = resolveServiceInput({
      defaultSdk: DefaultS3Sdk,
      clientKey: 'S3',
      sdkOrConfig,
      passedOptions,
      defaultOptions: DEFAULT_CLIENT_OPTIONS,
    });

    this.sdk = sdk;
    this.options = options;
    this.client = new sdk.S3(options);
  }

  getBucketARN(name) {
    return `arn:aws:s3:::${name}`;
  }

  async hasBucket(name) {
    try {
      await this.client.headBucket({ Bucket: name });
      return true;
    } catch (error) {
      rescueNotFound(error);
      return false;
    }
  }

  async putBucket(name) {
    if (!(await this.hasBucket(name))) {
      return this.client.createBucket({ Bucket: name });
    }
  }

  async deleteBucket(name) {
    if (await this.hasBucket(name)) {
      return this.client.deleteBucket({ Bucket: name });
    }
  }

  async getBucketLifecycle(name) {
    return this.client.getBucketLifecycleConfiguration({ Bucket: name });
  }

  async putBucketLifecycle(name, lifecycle) {
    return this.client.putBucketLifecycleConfiguration({
      Bucket: name,
      LifecycleConfiguration: lifecycle,
    });
  }

  async deleteBucketLifecycle(name) {
    return this.client.deleteBucketLifecycle({ Bucket: name });
  }

  async putBucketPolicy(name, policy) {
    return this.client.putBucketPolicy({
      Bucket: name,
      Policy: JSON.stringify(policy),
    });
  }

  async deleteBucketPolicy(name) {
    return this.client.deleteBucketPolicy({ Bucket: name });
  }

  async deletePublicAccessBlock(name) {
    return this.client.deletePublicAccessBlock({ Bucket: name });
  }

  async putBucketWebsite(name, websiteOptions = {}) {
    return this.client.putBucketWebsite({
      Bucket: name,
      WebsiteConfiguration: buildWebsiteConfiguration(websiteOptions),
    });
  }

  async putBucketRedirect(name, targetHost) {
    return this.client.putBucketWebsite({
      Bucket: name,
      WebsiteConfiguration: buildRedirectConfiguration(targetHost),
    });
  }

  async deleteBucketWebsite(name) {
    return this.client.deleteBucketWebsite({ Bucket: name });
  }

  async headObject(name, key) {
    try {
      return await this.client.headObject({ Bucket: name, Key: key });
    } catch (error) {
      rescueNotFound(error);
      return null;
    }
  }

  async hasObject(name, key) {
    const metadata = await this.headObject(name, key);
    return metadata !== null && metadata !== undefined;
  }

  async getObject(name, key) {
    try {
      const response = await this.client.getObject({ Bucket: name, Key: key });
      return await formatObjectRecord(key, response);
    } catch (error) {
      rescueNotFound(error);
      return null;
    }
  }

  async putObject(parameters) {
    return this.client.putObject(buildPutParameters(parameters));
  }

  async deleteObject(name, key) {
    if (await this.hasObject(name, key)) {
      return this.client.deleteObject({ Bucket: name, Key: key });
    }
  }

  async deleteObjects(name, keys) {
    return this.client.deleteObjects({
      Bucket: name,
      Delete: buildDeletePayload(keys),
    });
  }

  async collectObjects({ bucket, prefix, items = [], continuationToken }) {
    const parameters = buildListParameters({ bucket, prefix, continuationToken });
    const {
      IsTruncated,
      Contents,
      NextContinuationToken,
    } = await this.client.listObjectsV2(parameters);

    const accumulated = Contents ? [...items, ...Contents] : items;

    if (IsTruncated) {
      return this.collectObjects({
        bucket,
        prefix,
        items: accumulated,
        continuationToken: NextContinuationToken,
      });
    }

    return accumulated;
  }

  async listObjects(name, prefix) {
    return this.collectObjects({ bucket: name, prefix });
  }

  async deleteDirectory(name, prefix) {
    const objects = await this.listObjects(name, prefix);
    const keys = objects.map((object) => object.Key);

    for (const batch of partition(DELETE_BATCH_SIZE, keys)) {
      if (batch.length > 0) {
        await this.deleteObjects(name, batch);
      }
    }
  }

  async emptyBucket(name) {
    return this.deleteDirectory(name);
  }

  async getUploadURL(parameters) {
    const { signUrl } = parameters;
    const presign = signUrl ?? this.options.getSignedUrl ?? this.sdk.getSignedUrl;
    const command = new this.sdk.PutObjectCommand(buildUploadCommandParameters(parameters));
    return presign(this.client, command);
  }

  async putCORSConfig(input) {
    return this.client.putBucketCors(input);
  }
}
