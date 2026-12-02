import { S3 } from './s3.js';
import { CloudFormation } from './cloudformation.js';
import { CloudFront } from './cloudfront.js';
import { ACM, normalizeHostedZoneId } from './acm.js';
import { Route53, extractTopLevelDomain } from './route53.js';
import { SecretsManager, parseSecretName } from './secrets-manager.js';

export const Ensemble = {
  S3,
  CloudFormation,
  CloudFront,
  ACM,
  Route53,
  SecretsManager,
};

export {
  S3,
  CloudFormation,
  CloudFront,
  ACM,
  Route53,
  SecretsManager,
  extractTopLevelDomain,
  normalizeHostedZoneId,
  parseSecretName,
};
export default Ensemble;
