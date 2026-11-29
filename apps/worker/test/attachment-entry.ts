// Local fault barriers around real Worker orchestration, SQLite RPC and R2.
// This entrypoint is never used by deployed infrastructure.
import { createLocalJWKSet } from 'jose';
import { createWorker, type Env } from '../src/worker';
import type { AttachmentIO } from '../src/attachments';
import { SupervisorStore as ClockStore } from './entry';
export class SupervisorStore extends ClockStore {
  private observations: { action: string; detail: unknown }[] = [];
  observeTransfer(action: string, detail: unknown) { this.observations.push({ action, detail }); }
  transferObservations() { return this.observations; }
  observePut(key: string) {
    const rows = this.ctx.storage.sql.exec('SELECT object_key FROM pending_uploads WHERE object_key=?', key).toArray();
    if (rows.length !== 1) throw new Error('Missing pre-PUT inventory');
    this.observations.push({ action: 'put', detail: key });
  }
  removeUploadTask(operationId: string) {
    const row = this.ctx.storage.sql.exec<{ arguments: string }>('SELECT arguments FROM pending_uploads WHERE operation_id=?', operationId).toArray()[0];
    this.ctx.storage.sql.exec('DELETE FROM records WHERE id=?', JSON.parse(row.arguments).taskId);
  }
}
export default {
  fetch(request: Request<unknown, IncomingRequestCfProperties>, env: Env & { TEST_JWKS: string }, ctx: ExecutionContext) {
    const fault = request.headers.get('x-test-transfer-fault');
    const ns = env.STORE as unknown as DurableObjectNamespace<SupervisorStore>;
    const control = ns.get(ns.idFromName('supervisor-store-v1'));
    const wrap = ({ store, bucket }: AttachmentIO): AttachmentIO => ({
      store: {
        async reserveUpload(args, identity, lease) {
          await control.observeTransfer('reserve', args);
          return store.reserveUpload(args, identity, lease);
        },
        async publishUpload(args, identity) {
          await control.observeTransfer('publish', args);
          if (fault === 'publish_typed_unknown') return { outcome: 'unknown', error: 'upload_pending', objectDisposition: 'retain' };
          if (fault?.startsWith('disposition_')) return {
            outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'delete_reserved',
            objectKey: args.reservation.objectKey + (fault === 'disposition_key' ? '/other' : ''),
            generation: args.reservation.generation + (fault === 'disposition_generation' ? 1 : 0),
            fence: args.reservation.fence + (fault === 'disposition_fence' ? 1 : 0),
          };
          if (fault === 'publish_before' || fault === 'publish_unknown') throw new Error('Synthetic missing answer');
          if (fault === 'reject' || fault === 'reject_delete_failed') await control.removeUploadTask(args.reservation.operationId);
          const result = await store.publishUpload(args, identity);
          if (fault === 'publish_after' || fault === 'publish_after_unknown') throw new Error('Synthetic missing answer');
          return result;
        },
        async statusByObjectKey(args, identity) {
          await control.observeTransfer('status', args);
          if (fault === 'publish_unknown' || fault === 'publish_after_unknown') throw new Error('Synthetic unavailable status');
          return store.statusByObjectKey(args, identity);
        },
        downloadFile: (args, identity) => store.downloadFile(args, identity),
      },
      bucket: new Proxy(bucket, {
        get(target, key) {
          if (key === 'put') return async (...args: Parameters<R2Bucket['put']>) => {
            await control.observePut(args[0]);
            if (fault === 'put_before') throw new Error('Synthetic failed PUT');
            if (fault === 'late_match' || fault === 'late_mismatch') {
              const bytes = fault === 'late_match' ? args[1] : new Uint8Array([0x7a]);
              await target.put(args[0], bytes, fault === 'late_match' ? args[2] : {});
            }
            const result = await target.put(...args);
            if (fault === 'put_after') throw new Error('Synthetic lost PUT answer');
            return result;
          };
          if (key === 'head') return async (key: string) => { await control.observeTransfer('head', key); return target.head(key); };
          if (key === 'delete') return async (key: string) => {
            await control.observeTransfer('delete', key);
            if (fault === 'reject_delete_failed') throw new Error('Synthetic failed delete');
            return target.delete(key);
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    });
    return createWorker(createLocalJWKSet(JSON.parse(env.TEST_JWKS)), wrap).fetch!(request, env, ctx);
  },
};
