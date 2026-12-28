import { SetMetadata } from '@nestjs/common';

export const IDEMPOTENT_KEY = 'idempotent';
export const IDEMPOTENT_COMMAND_TYPE_KEY = 'idempotentCommandType';

export const IDEMPOTENT_REPLAY_SAFE_KEY = 'idempotentReplaySafe';

/**
 * `replaySafe`: running the handler a second time with the same key can not duplicate anything (it
 * dedupes by itself: a client id, a conditional UPDATE). Only such a command may be taken over after
 * a crash; any other one answers IDEMPOTENCY_OUTCOME_UNKNOWN so the client checks state first.
 */
export const Idempotent =
  (commandType: string, options: { replaySafe?: boolean } = {}) =>
  (target: any, key?: any, descriptor?: any) => {
    SetMetadata(IDEMPOTENT_REPLAY_SAFE_KEY, options.replaySafe === true)(target, key, descriptor);
    SetMetadata(IDEMPOTENT_KEY, true)(target, key, descriptor);
    SetMetadata(IDEMPOTENT_COMMAND_TYPE_KEY, commandType)(target, key, descriptor);
    return descriptor;
  };
