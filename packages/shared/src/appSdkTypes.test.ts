import { describe, expect, expectTypeOf, it } from 'vitest';
import { BridgeRequestSchema, type AppContext, type RepoFile, type State } from './index';
import type { ProofdeckContext, ProofdeckRepoFile, ProofdeckSdk, ProofdeckState } from './appSdkTypes';

/*
 * appSdkTypes.ts is what an agent building an app is told it can use. These
 * checks fail when proofdeck's real types drift from that promise.
 */
describe('the declarations apps are built against', () => {
  it('describe a subset of the real state', () => {
    expectTypeOf<State>().toExtend<ProofdeckState>();
  });

  it('describe the real context and repository file exactly', () => {
    expectTypeOf<AppContext>().toEqualTypeOf<ProofdeckContext>();
    expectTypeOf<RepoFile>().toEqualTypeOf<ProofdeckRepoFile>();
  });

  it('declare every bridge method the SDK exposes', () => {
    // subscribe/unsubscribe are behind onEvent; the rest are SDK methods of the same name.
    // storage and complete are reached as proofdeck.storage.* and proofdeck.claude.complete.
    const sdkMethods = new Set<string>([
      'getContext', 'getState', 'getReview', 'getDiff', 'readFile', 'open', 'onEvent', 'onContext',
      'createTask', 'decideApproval', 'sendMessage', 'storage', 'fetch', 'complete',
    ]);
    expectTypeOf<keyof ProofdeckSdk>().toEqualTypeOf<
      | 'getContext' | 'getState' | 'getReview' | 'getDiff' | 'readFile' | 'open' | 'onEvent' | 'onContext'
      | 'createTask' | 'decideApproval' | 'sendMessage' | 'storage' | 'fetch' | 'claude'
    >();
    const methods = BridgeRequestSchema.options.map((option) => option.shape.method.value);
    for (const method of methods) {
      if (method === 'subscribe' || method === 'unsubscribe') continue;
      expect(sdkMethods).toContain(method);
    }
  });
});
