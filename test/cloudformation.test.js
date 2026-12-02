import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as CloudFormationSdk from '@aws-sdk/client-cloudformation';
import { mockClient } from 'aws-sdk-client-mock';
import { Ensemble } from '../src/index.js';

const cfMock = mockClient(CloudFormationSdk.CloudFormationClient);

describe('Ensemble.CloudFormation', () => {
  let cloudformation;
  let waitCalls;

  beforeEach(() => {
    cfMock.reset();
    waitCalls = 0;
    cloudformation = new Ensemble.CloudFormation(CloudFormationSdk, {
      region: 'us-east-1',
      pollInterval: 10,
      wait: async () => {
        waitCalls += 1;
      },
    });
  });

  describe('constructor forms', () => {
    it('supports default SDK fallback and option merging', async () => {
      const defaultCf = new Ensemble.CloudFormation();
      assert.equal(defaultCf.sdk, CloudFormationSdk);
      assert.deepEqual(defaultCf.options, { region: 'us-east-1' });

      const regionalCf = new Ensemble.CloudFormation({
        region: 'us-west-2',
        pollInterval: 25,
      });
      assert.equal(regionalCf.sdk, CloudFormationSdk);
      assert.deepEqual(regionalCf.options, { region: 'us-west-2' });
      assert.equal(regionalCf.pollInterval, 25);

      cfMock.on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'probe' }).resolves({
        Stacks: [{ StackName: 'probe', StackStatus: 'CREATE_COMPLETE' }],
      });
      assert.equal(await defaultCf.hasStack('probe'), true);
    });
  });

  describe('getStack and hasStack', () => {
    it('returns stack status and raw stack when present', async () => {
      const rawStack = { StackName: 'app-stack', StackStatus: 'CREATE_COMPLETE' };
      cfMock.on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'app-stack' }).resolves({
        Stacks: [rawStack],
      });

      const stack = await cloudformation.getStack('app-stack');
      assert.deepEqual(stack, {
        status: 'CREATE_COMPLETE',
        _: rawStack,
      });
      assert.equal(await cloudformation.hasStack('app-stack'), true);
    });

    it('returns undefined for getStack and false for hasStack when missing', async () => {
      cfMock.on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'missing' }).rejects(
        new Error('Stack with id missing does not exist')
      );

      assert.equal(await cloudformation.getStack('missing'), undefined);
      assert.equal(await cloudformation.hasStack('missing'), false);
    });
  });

  describe('deployStack state machine', () => {
    it('creates a missing stack and waits through IN_PROGRESS until CREATE_COMPLETE', async () => {
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'new-stack' })
        .rejectsOnce(new Error('Does not exist'))
        .resolvesOnce({
          Stacks: [{ StackName: 'new-stack', StackStatus: 'CREATE_IN_PROGRESS' }],
        })
        .resolvesOnce({
          Stacks: [{ StackName: 'new-stack', StackStatus: 'CREATE_COMPLETE' }],
        });

      cfMock.on(CloudFormationSdk.CreateStackCommand).resolves({ StackId: 'arn:stack/1' });

      const result = await cloudformation.deployStack({
        name: 'new-stack',
        template: 'Resources: {}',
        capabilities: ['CAPABILITY_NAMED_IAM'],
      });

      assert.equal(result.status, 'CREATE_COMPLETE');
      assert.equal(waitCalls, 1);
      assert.deepEqual(
        cfMock.commandCalls(CloudFormationSdk.CreateStackCommand)[0].args[0].input,
        {
          StackName: 'new-stack',
          TemplateBody: 'Resources: {}',
          Capabilities: ['CAPABILITY_NAMED_IAM'],
        }
      );
    });

    it('updates an existing completed stack and waits until UPDATE_COMPLETE', async () => {
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'existing-stack' })
        .resolvesOnce({
          Stacks: [{ StackName: 'existing-stack', StackStatus: 'CREATE_COMPLETE' }],
        })
        .resolvesOnce({
          Stacks: [{ StackName: 'existing-stack', StackStatus: 'UPDATE_IN_PROGRESS' }],
        })
        .resolvesOnce({
          Stacks: [{ StackName: 'existing-stack', StackStatus: 'UPDATE_COMPLETE' }],
        });

      cfMock.on(CloudFormationSdk.UpdateStackCommand).resolves({});

      const result = await cloudformation.deployStack('existing-stack', {
        AWSTemplateFormatVersion: '2010-09-09',
      });

      assert.equal(result.status, 'UPDATE_COMPLETE');
      assert.equal(waitCalls, 1);
      assert.equal(cfMock.commandCalls(CloudFormationSdk.UpdateStackCommand).length, 1);
      assert.deepEqual(
        cfMock.commandCalls(CloudFormationSdk.UpdateStackCommand)[0].args[0].input,
        {
          StackName: 'existing-stack',
          TemplateBody: JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09' }),
          Capabilities: ['CAPABILITY_IAM'],
        }
      );
    });

    it('deletes and recreates a stack that starts in ROLLBACK_COMPLETE', async () => {
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'rolled-back' })
        .resolvesOnce({
          Stacks: [{ StackName: 'rolled-back', StackStatus: 'ROLLBACK_COMPLETE' }],
        })
        .resolvesOnce({
          Stacks: [{ StackName: 'rolled-back', StackStatus: 'DELETE_IN_PROGRESS' }],
        })
        .resolvesOnce({
          Stacks: [{ StackName: 'rolled-back', StackStatus: 'DELETE_COMPLETE' }],
        })
        .resolvesOnce({
          Stacks: [{ StackName: 'rolled-back', StackStatus: 'CREATE_COMPLETE' }],
        });

      cfMock.on(CloudFormationSdk.DeleteStackCommand).resolves({});
      cfMock.on(CloudFormationSdk.CreateStackCommand).resolves({});

      const result = await cloudformation.deployStack('rolled-back', 'Resources: {}');

      assert.equal(result.status, 'CREATE_COMPLETE');
      assert.equal(cfMock.commandCalls(CloudFormationSdk.DeleteStackCommand).length, 1);
      assert.equal(cfMock.commandCalls(CloudFormationSdk.CreateStackCommand).length, 1);
      assert.equal(waitCalls, 1);
    });

    it('gracefully ignores "No updates are to be performed" errors during update', async () => {
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'unchanged-stack' })
        .resolves({
          Stacks: [{ StackName: 'unchanged-stack', StackStatus: 'UPDATE_COMPLETE' }],
        });

      cfMock
        .on(CloudFormationSdk.UpdateStackCommand)
        .rejects(new Error('ValidationError: No updates are to be performed.'));

      const result = await cloudformation.deployStack('unchanged-stack', 'Resources: {}');
      assert.equal(result.status, 'UPDATE_COMPLETE');
    });

    it('throws when a deployment transitions into ROLLBACK_COMPLETE or FAILED', async () => {
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'bad-update' })
        .resolvesOnce({
          Stacks: [{ StackName: 'bad-update', StackStatus: 'CREATE_COMPLETE' }],
        })
        .resolvesOnce({
          Stacks: [{ StackName: 'bad-update', StackStatus: 'UPDATE_ROLLBACK_COMPLETE' }],
        });

      cfMock.on(CloudFormationSdk.UpdateStackCommand).resolves({});

      await assert.rejects(
        () => cloudformation.deployStack('bad-update', 'Resources: {}'),
        /Deploy failed for \[ bad-update \]/
      );

      cfMock.reset();
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'broken-delete' })
        .resolves({
          Stacks: [{ StackName: 'broken-delete', StackStatus: 'DELETE_FAILED' }],
        });

      await assert.rejects(
        () => cloudformation.deployStack('broken-delete', 'Resources: {}'),
        /Unable to gracefully recover from state \[ broken-delete \]/
      );
    });
  });

  describe('deployStackAsync and deleteStack', () => {
    it('deployStackAsync creates or updates without waiting', async () => {
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'async-new' })
        .rejects(new Error('Not found'));
      cfMock.on(CloudFormationSdk.CreateStackCommand).resolves({});

      await cloudformation.deployStackAsync('async-new', 'Resources: {}');
      assert.deepEqual(
        cfMock.commandCalls(CloudFormationSdk.CreateStackCommand)[0].args[0].input,
        {
          StackName: 'async-new',
          TemplateBody: 'Resources: {}',
          Capabilities: ['CAPABILITY_IAM'],
        }
      );

      cfMock.reset();
      cfMock
        .on(CloudFormationSdk.DescribeStacksCommand, { StackName: 'async-existing' })
        .resolves({
          Stacks: [{ StackName: 'async-existing', StackStatus: 'CREATE_COMPLETE' }],
        });
      cfMock.on(CloudFormationSdk.UpdateStackCommand).resolves({});

      await cloudformation.deployStackAsync({
        name: 'async-existing',
        template: 'Resources: {}',
        capabilities: ['CAPABILITY_NAMED_IAM'],
      });
      assert.deepEqual(
        cfMock.commandCalls(CloudFormationSdk.UpdateStackCommand)[0].args[0].input,
        {
          StackName: 'async-existing',
          TemplateBody: 'Resources: {}',
          Capabilities: ['CAPABILITY_NAMED_IAM'],
        }
      );
    });

    it('deleteStack calls DeleteStackCommand', async () => {
      cfMock.on(CloudFormationSdk.DeleteStackCommand).resolves({});

      await cloudformation.deleteStack('old-stack');
      assert.deepEqual(
        cfMock.commandCalls(CloudFormationSdk.DeleteStackCommand)[0].args[0].input,
        { StackName: 'old-stack' }
      );
    });
  });
});
