// TEST-ONLY entrypoint. SST uses apps/worker/src/worker.ts, which cannot read TEST_JWKS.
import { createLocalJWKSet } from 'jose';
import { routeClass } from '../src/auth';
import { createWorker, type Env } from '../src/worker';
import { SupervisorStore as ProductionStore } from '../src/store';
// Test-only clock injection. Production RPC has no clock override.
export class SupervisorStore extends ProductionStore {
  private testNow?: number;
  private dashboardUpgradeGate?: Promise<void>;
  private releaseDashboardUpgrade?: () => void;
  private dashboardCloses: { time: number; code: number }[] = [];
  dashboardClock() { return performance.now(); }
  dashboardCloseEvents() { return this.dashboardCloses; }
  override webSocketClose(socket: WebSocket, code: number, reason: string) {
    this.dashboardCloses.push({ time: performance.now(), code });
    super.webSocketClose(socket, code, reason);
  }
  holdDashboardUpgrades() {
    this.dashboardUpgradeGate = new Promise(resolve => { this.releaseDashboardUpgrade = resolve; });
  }
  releaseDashboardUpgrades() {
    this.releaseDashboardUpgrade?.();
    this.dashboardUpgradeGate = undefined;
    this.releaseDashboardUpgrade = undefined;
  }
  override async fetch(request: Request) {
    // Hold before ProductionStore accepts a socket or sends its first resync.
    // Awaiting this promise allows mutation/release RPCs to proceed in the DO.
    if (new URL(request.url).pathname === '/api/ws') await this.dashboardUpgradeGate;
    return super.fetch(request);
  }
  closeDashboardSockets() {
    this.dashboardCloses = [];
    const serverClose = [];
    for (const socket of this.ctx.getWebSockets()) {
      serverClose.push(performance.now());
      socket.close(1011, 'Synthetic server reconnect');
    }
    return serverClose;
  }
  async broadcastTestResync(ids: string[]) { return this['broadcast']((await this.dashboard()).version, ids); }
  setAttachmentNow(now: number) { this.testNow = now; }
  private testSourceNow?: number;
  setSourceNow(now: number) { this.testSourceNow = now; }
  protected override sourceNow(): number { return this.testSourceNow ?? super.sourceNow(); }
  protected override attachmentNow(): number { return this.testNow ?? (Number((this.env as { TEST_ATTACHMENT_NOW?: string }).TEST_ATTACHMENT_NOW || 0) || super.attachmentNow()); }
}
export default {
  fetch(request: Request<unknown, IncomingRequestCfProperties>, env: Env & { TEST_JWKS: string; TEST_LOCAL_ASSERTION?: string }, ctx: ExecutionContext) {
    if (env.TEST_LOCAL_ASSERTION && !request.headers.has('Cf-Access-Jwt-Assertion')) {
      const headers = new Headers(request.headers);
      headers.set('Cf-Access-Jwt-Assertion', JSON.parse(env.TEST_LOCAL_ASSERTION)[routeClass(new URL(request.url).pathname)]);
      request = new Request(request, { headers }) as typeof request;
    }
    return createWorker(createLocalJWKSet(JSON.parse(env.TEST_JWKS))).fetch!(request, env, ctx);
  },
};
