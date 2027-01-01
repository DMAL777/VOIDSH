// 独立可信启动入口。避免 Node 原生类型剥离对 node_modules 下 TypeScript 的限制。
import { preloadPiExtension } from '../../apps/host/src/adapters/pi-events.ts';
import permissionSystem from 'pi-permission-system';
preloadPiExtension(permissionSystem);
await import('../../apps/host/src/main.ts');
