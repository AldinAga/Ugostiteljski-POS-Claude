import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { MODULE_KEY } from '../../common/guards/module.decorator';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';
import { SKIP_AUTH_KEY } from '../../common/guards/jwt-auth.decorator';
import {
  PRINCIPAL_THROTTLE_KEY,
  PrincipalThrottleGuard,
} from '../../common/guards/principal-throttle.guard';
import { GatewayDeviceAuthGuard } from '../devices/gateway-device-auth.guard';
import {
  FiscalSettingsController,
  FiscalSettingsGatewayController,
} from './fiscal-settings.controller';
import {
  AcknowledgeStornoThresholdDto,
  SetStornoThresholdDto,
  StornoThresholdQueryDto,
} from './fiscal-settings.dto';

// Same options as main.ts.
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
});
const run = (metatype: any, value: any) => pipe.transform(value, { type: 'body', metatype });
const LOC = '22222222-2222-4222-8222-222222222222';

describe('storno threshold DTOs', () => {
  it('accepts the bounds', async () => {
    await expect(
      run(SetStornoThresholdDto, { locationId: LOC, thresholdMinor: 0 })
    ).resolves.toBeTruthy();
    await expect(
      run(SetStornoThresholdDto, { locationId: LOC, thresholdMinor: 2147483647 })
    ).resolves.toBeTruthy();
  });

  it.each([
    ['negative', { locationId: LOC, thresholdMinor: -1 }],
    ['above the integer column', { locationId: LOC, thresholdMinor: 2147483648 }],
    ['decimal', { locationId: LOC, thresholdMinor: 10.5 }],
    ['missing', { locationId: LOC }],
    ['extra field', { locationId: LOC, thresholdMinor: 1, tenantId: LOC }],
    ['bad location', { locationId: 'x', thresholdMinor: 1 }],
  ])('PUT body rejects %s', async (_n, body) => {
    await expect(run(SetStornoThresholdDto, body)).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([{ version: 0 }, { version: 1.5 }, { version: 2147483648 }, {}, { version: 1, x: 1 }])(
    'acknowledge body rejects %j',
    async (body) => {
      await expect(run(AcknowledgeStornoThresholdDto, body)).rejects.toBeInstanceOf(
        BadRequestException
      );
    }
  );

  it('acknowledge accepts version 1', async () => {
    await expect(run(AcknowledgeStornoThresholdDto, { version: 1 })).resolves.toBeTruthy();
  });

  it('query needs a uuid locationId', async () => {
    await expect(run(StornoThresholdQueryDto, { locationId: 'nope' })).rejects.toBeInstanceOf(
      BadRequestException
    );
    await expect(run(StornoThresholdQueryDto, {})).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('storno threshold route protection', () => {
  const reflector = new Reflector();
  const proto = (c: any, m: string) => c.prototype[m];

  it.each(['get', 'set'])('admin %s needs the fiscalization module and settings.manage', (m) => {
    expect(reflector.get(MODULE_KEY, FiscalSettingsController)).toBe('fiscalization');
    expect(reflector.get(PERMISSION_KEY, proto(FiscalSettingsController, m))).toBe(
      'settings.manage'
    );
    expect(reflector.get(SKIP_AUTH_KEY, proto(FiscalSettingsController, m))).toBeFalsy();
  });

  it.each(['pending', 'acknowledge', 'providerMode'])(
    'gateway %s is credential-guarded and throttled',
    (m) => {
      const handler = proto(FiscalSettingsGatewayController, m);
      expect(reflector.get(SKIP_AUTH_KEY, handler)).toBe(true);
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        GatewayDeviceAuthGuard,
        PrincipalThrottleGuard,
      ]);
      expect(Reflect.getMetadata(PRINCIPAL_THROTTLE_KEY, handler)).toMatchObject({
        principal: 'gateway',
      });
    }
  );
});
