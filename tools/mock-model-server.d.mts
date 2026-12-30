// M0 测试夹具的类型声明（夹具本身是 .mjs，无类型；这里只声明给测试用的工厂）。
import type { Server } from "node:http";

export declare function createMockServer(): Server;
