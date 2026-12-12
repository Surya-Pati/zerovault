import app from './app';
import { startPayloadWorker } from './services/payloadWorker';
import { Web3BridgeService } from './services/bridge';
import { destroyRpcProviders } from './services/escrow.service';
import prisma from './prisma';
import { JsonRpcProvider, WebSocketProvider } from 'ethers';

const port = process.env.PORT || 3001;

const server = app.listen(port, () => {
  console.log(`Backend server running on port ${port}`);

  if (process.env.NODE_ENV !== 'test') {
    const rpcUrl = process.env.RPC_URL || 'http://127.0.0.1:8545';
    const contractAddress = process.env.ZEROVAULT_CONTRACT_ADDRESS || '';

    let provider: JsonRpcProvider | WebSocketProvider;
    if (rpcUrl.includes('alchemy.com') || rpcUrl.startsWith('wss://') || rpcUrl.startsWith('ws://')) {
      const wsUrl = rpcUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
      console.log(`[Startup] Connecting via WebSocket push provider...`);
      provider = new WebSocketProvider(wsUrl);
    } else {
      const isLocal = rpcUrl.includes('127.0.0.1') || rpcUrl.includes('localhost');
      const pollingInterval = Number(process.env.RPC_POLLING_INTERVAL_MS || (isLocal ? 1000 : 12000));
      provider = new JsonRpcProvider(rpcUrl, undefined, { polling: true, pollingInterval });
    }

    let workerHandle: { stop: () => Promise<void> | void } | null = null;
    let bridge: Web3BridgeService | null = null;

    try {
      workerHandle = startPayloadWorker({ intervalMs: 30000 });

      if (contractAddress) {
        bridge = new Web3BridgeService({ provider, contractAddress });
        bridge.start().catch((err) => {
          console.error('[Web3Bridge] Failed to start (non-fatal):', err.message);
        });
      } else {
        console.warn('[Web3Bridge] ZEROVAULT_CONTRACT_ADDRESS not set. Bridge disabled. API server will still work.');
      }
    } catch (err: any) {
      console.error('[Startup] Web3/Worker initialization failed (non-fatal):', err.message);
    }

    const shutdown = async (signal: string) => {
      console.log(`[Shutdown] Received ${signal}. Closing services...`);
      await workerHandle?.stop();
      bridge?.stop();
      destroyRpcProviders();
      server.close(async () => {
        await prisma.$disconnect().catch(() => {});
        process.exit(0);
      });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }
});
