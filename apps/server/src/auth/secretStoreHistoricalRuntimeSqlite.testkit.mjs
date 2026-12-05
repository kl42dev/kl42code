import { layer as sqliteLayer } from "@t3tools/shared/nodeSqliteClient";

export * from "@t3tools/shared/nodeSqliteClient";

export const layer = (config) =>
  sqliteLayer({ ...config, readerWorker: false, writerWorker: false });
