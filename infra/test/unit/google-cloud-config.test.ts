import * as cdk from 'aws-cdk-lib';
import {
  assertGoogleCloudConfig,
  EXAMPLE_GOOGLE_CLOUD_CONFIG,
  GOOGLE_CLOUD_CONTEXT_KEY,
  googleCloudConfig,
  wifAudience,
} from '../../lib/constructs/config/google-cloud';

describe('googleCloud tenant config', () => {
  it('accepts a complete config', () => {
    expect(() => assertGoogleCloudConfig(EXAMPLE_GOOGLE_CLOUD_CONFIG)).not.toThrow();
  });

  it('fails closed, naming every missing or bad field', () => {
    expect(() => assertGoogleCloudConfig(undefined)).toThrow(
      /wifPoolProjectNumber.*vertexProjectIds.*chatServiceAccounts.*directoryReaderServiceAccount.*contentSyncServiceAccount/,
    );
    expect(() =>
      assertGoogleCloudConfig({ ...EXAMPLE_GOOGLE_CLOUD_CONFIG, wifPoolProjectNumber: 'abc' }),
    ).toThrow(/wifPoolProjectNumber/);
    expect(() =>
      assertGoogleCloudConfig({ ...EXAMPLE_GOOGLE_CLOUD_CONFIG, vertexProjectIds: { dev: '' } }),
    ).toThrow(/vertexProjectIds/);
  });

  it('uses context when set, and rejects an incomplete context', () => {
    const custom = { ...EXAMPLE_GOOGLE_CLOUD_CONFIG, wifPoolProjectNumber: '42' };
    const app = new cdk.App({ context: { [GOOGLE_CLOUD_CONTEXT_KEY]: custom } });
    expect(googleCloudConfig(app).wifPoolProjectNumber).toBe('42');

    const bad = new cdk.App({ context: { [GOOGLE_CLOUD_CONTEXT_KEY]: { wifPoolProjectNumber: '42' } } });
    expect(() => googleCloudConfig(bad)).toThrow(/vertexProjectIds/);
  });

  it('falls back to the example values only when no context is set', () => {
    expect(googleCloudConfig(new cdk.App())).toBe(EXAMPLE_GOOGLE_CLOUD_CONFIG);
  });

  it('builds a provider audience in the aws-agent-broker pool', () => {
    expect(wifAudience(EXAMPLE_GOOGLE_CLOUD_CONFIG, 'vertex-ai')).toBe(
      '//iam.googleapis.com/projects/000000000000/locations/global/' +
        'workloadIdentityPools/aws-agent-broker/providers/vertex-ai',
    );
  });
});
