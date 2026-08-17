import { SetMetadata } from '@nestjs/common';

export const IDEMPOTENT_KEY = 'idempotent';
export const IDEMPOTENT_COMMAND_TYPE_KEY = 'idempotentCommandType';

export const Idempotent = (commandType: string) => (target: any, key?: any, descriptor?: any) => {
  SetMetadata(IDEMPOTENT_KEY, true)(target, key, descriptor);
  SetMetadata(IDEMPOTENT_COMMAND_TYPE_KEY, commandType)(target, key, descriptor);
  return descriptor;
};
