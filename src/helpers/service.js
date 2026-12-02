const CONFIG_WRAPPER_KEYS = ['sdk', 'options'];

function isSdkModule(candidate, clientKey) {
  return typeof candidate?.[clientKey] === 'function';
}

function isWrappedConfig(candidate) {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    CONFIG_WRAPPER_KEYS.some((key) => key in candidate)
  );
}

function splitServiceOptions(rawOptions) {
  const { cloudformation, route53, ...options } = rawOptions ?? {};
  return { options, cloudformation, route53 };
}

export function resolveServiceInput({
  defaultSdk,
  clientKey,
  sdkOrConfig,
  passedOptions,
  defaultOptions = { region: 'us-east-1' },
}) {
  const passed = splitServiceOptions(passedOptions);

  if (!sdkOrConfig) {
    return {
      sdk: defaultSdk,
      options: { ...defaultOptions, ...passed.options },
      cloudformation: passed.cloudformation,
      route53: passed.route53,
    };
  }

  if (isSdkModule(sdkOrConfig, clientKey)) {
    return {
      sdk: sdkOrConfig,
      options: { ...defaultOptions, ...passed.options },
      cloudformation: passed.cloudformation,
      route53: passed.route53,
    };
  }

  if (isWrappedConfig(sdkOrConfig)) {
    const wrapped = splitServiceOptions(sdkOrConfig.options);
    return {
      sdk: sdkOrConfig.sdk ?? defaultSdk,
      options: { ...defaultOptions, ...wrapped.options, ...passed.options },
      cloudformation:
        sdkOrConfig.cloudformation ?? wrapped.cloudformation ?? passed.cloudformation,
      route53: sdkOrConfig.route53 ?? wrapped.route53 ?? passed.route53,
    };
  }

  const direct = splitServiceOptions(sdkOrConfig);
  return {
    sdk: defaultSdk,
    options: { ...defaultOptions, ...direct.options, ...passed.options },
    cloudformation: direct.cloudformation ?? passed.cloudformation,
    route53: direct.route53 ?? passed.route53,
  };
}
