/**
 * A2A JSON-RPC 2.0 wire types, shared by jsonrpc.ts (dispatcher) and
 * v1-codec.ts (1.0 protobuf-JSON boundary) so neither imports the other
 * for types. jsonrpc.ts re-exports these for compatibility.
 */

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: any;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
