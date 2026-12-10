import type {
  Actor,
  Controls,
  Delivery,
  InstanceToken,
  MessageId,
  SessionId,
  openEngine,
} from '@dokana/engine';
type Distinct<A, B> = A extends B ? false : B extends A ? false : true;
type Check<T extends true> = T;
// These assertions compile against the installed public signatures, not just the aliases.
export type IdentityContract = [
  Check<Distinct<Actor['id'], Delivery['id']>>,
  Check<Distinct<InstanceToken, SessionId | MessageId>>,
  Check<Distinct<Parameters<Controls['send']>[0], Delivery['id']>>,
  Check<Distinct<Parameters<ReturnType<typeof openEngine>['decide']>[0], Actor['id']>>,
];

export type RootSettlementContract = Check<
  Parameters<ReturnType<typeof openEngine>['rootSettled']> extends [] ? true : false
>;
