import * as DefaultCloudFormationSdk from '@aws-sdk/client-cloudformation';
import { isString, resolveServiceInput, runStateMachine, sleep } from './helpers/index.js';

const DEFAULT_CLIENT_OPTIONS = { region: 'us-east-1' };
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_CAPABILITIES = ['CAPABILITY_IAM'];
const NO_UPDATES_PATTERN = /No updates/i;

function serializeTemplateBody(template) {
  if (isString(template)) {
    return String(template);
  }

  return JSON.stringify(template);
}

function resolveDeployInput(nameOrParameters, templateBody) {
  if (isString(nameOrParameters)) {
    return {
      name: nameOrParameters,
      template: templateBody,
      capabilities: undefined,
    };
  }

  return {
    name: nameOrParameters.name,
    template: nameOrParameters.template,
    capabilities: nameOrParameters.capabilities,
  };
}

function buildStackTemplateRequest({ name, template, capabilities }) {
  const request = {
    StackName: name,
    TemplateBody: serializeTemplateBody(template),
  };

  if (capabilities !== undefined) {
    request.Capabilities = capabilities;
  }

  return request;
}

function isNoUpdatesError(error) {
  return NO_UPDATES_PATTERN.test(String(error));
}

export class CloudFormation {
  constructor(sdkOrConfig, passedOptions) {
    const { sdk, options } = resolveServiceInput({
      defaultSdk: DefaultCloudFormationSdk,
      clientKey: 'CloudFormation',
      sdkOrConfig,
      passedOptions,
      defaultOptions: DEFAULT_CLIENT_OPTIONS,
    });
    const {
      pollInterval = DEFAULT_POLL_INTERVAL_MS,
      wait = sleep,
      ...clientOptions
    } = options;

    this.sdk = sdk;
    this.options = clientOptions;
    this.pollInterval = pollInterval;
    this.wait = wait;
    this.client = new sdk.CloudFormation(clientOptions);
  }

  async getStack(name) {
    try {
      const { Stacks } = await this.client.describeStacks({ StackName: name });
      const stack = Stacks?.[0];
      if (!stack) {
        return undefined;
      }

      return {
        status: stack.StackStatus,
        _: stack,
      };
    } catch {
      return undefined;
    }
  }

  async hasStack(name) {
    const stack = await this.getStack(name);
    return stack !== undefined;
  }

  async refreshStatus(context) {
    context.stack = await this.getStack(context.name);
    return context.stack?.status ?? 'create';
  }

  buildTransitionNodes() {
    const getStatus = (context) => this.refreshStatus(context);

    return [
      {
        pattern: 'start',
        next: getStatus,
        nodes: [
          {
            pattern: /UPDATE_ROLLBACK_(COMPLETE|FAILED)$/,
            next: () => 'update',
          },
          {
            pattern: /ROLLBACK_(COMPLETE|FAILED)$/,
            next: () => 'delete',
          },
          {
            pattern: /COMPLETE$/,
            next: () => 'update',
          },
        ],
      },
      {
        pattern: 'create',
        action: ({ template }) => this.client.createStack(template),
        next: getStatus,
      },
      {
        pattern: 'update',
        action: ({ template }) => this.client.updateStack(template),
        next: getStatus,
      },
      {
        pattern: 'delete',
        action: ({ name }) => this.client.deleteStack({ StackName: name }),
        next: getStatus,
      },
      {
        pattern: 'done',
        result: ({ stack }) => stack,
      },
      {
        pattern: /^(CREATE|UPDATE)_COMPLETE$/,
        next: () => 'done',
      },
      {
        pattern: 'DELETE_COMPLETE',
        next: () => 'create',
      },
      {
        pattern: /ROLLBACK_(COMPLETE|FAILED)$/,
        next: ({ name }) => {
          throw new Error(`Deploy failed for [ ${name} ]`);
        },
      },
      {
        pattern: /IN_PROGRESS$/,
        action: () => this.wait(this.pollInterval),
        next: getStatus,
      },
      {
        pattern: /FAILED$/,
        result: ({ name }) => {
          throw new Error(`Unable to gracefully recover from state [ ${name} ]`);
        },
      },
    ];
  }

  async deployStack(nameOrParameters, templateBody) {
    const {
      name,
      template,
      capabilities = DEFAULT_CAPABILITIES,
    } = resolveDeployInput(nameOrParameters, templateBody);
    const state = { name: 'start' };
    const context = {
      name,
      template: buildStackTemplateRequest({ name, template, capabilities }),
    };

    try {
      return await runStateMachine({
        nodes: this.buildTransitionNodes(),
        state,
        context,
      });
    } catch (error) {
      if (!isNoUpdatesError(error)) {
        throw error;
      }
      return context.stack;
    }
  }

  async deployStackAsync(nameOrParameters, templateBody) {
    const {
      name,
      template,
      capabilities = DEFAULT_CAPABILITIES,
    } = resolveDeployInput(nameOrParameters, templateBody);

    const request = buildStackTemplateRequest({ name, template, capabilities });

    if (await this.hasStack(name)) {
      return this.client.updateStack(request);
    }

    return this.client.createStack(request);
  }

  async deleteStack(name) {
    return this.client.deleteStack({ StackName: name });
  }
}
