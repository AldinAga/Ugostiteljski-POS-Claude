import { Global, Module } from '@nestjs/common';
import { ObjectStorageService } from './object-storage.service';

/**
 * Global module exposing ObjectStorageService app-wide, mirroring the
 * @Global() DatabaseModule pattern (apps/cloud-api/src/database/database.module.ts)
 * — object storage, like the database connection, is a cross-cutting
 * infrastructure dependency rather than a feature module.
 */
@Global()
@Module({
  providers: [ObjectStorageService],
  exports: [ObjectStorageService],
})
export class StorageModule {}
