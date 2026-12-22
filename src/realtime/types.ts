import type { ToolCall, ToolCallResult, ToolDefinition } from '../core/types.js';

export type WebSocketEventListener = ( event: unknown ) => void;

export type WebSocketLike =
    {
        readonly readyState : number
        send( data: string | Uint8Array | ArrayBuffer ) : void
        close( code? : number, reason? : string ) : void
        addEventListener?( type: string, listener: WebSocketEventListener ) : void
        removeEventListener?( type: string, listener: WebSocketEventListener ) : void
        onopen?    : WebSocketEventListener | null
        onmessage? : WebSocketEventListener | null
        onerror?   : WebSocketEventListener | null
        onclose?   : WebSocketEventListener | null
    }

export type WebSocketFactoryOptions =
    {
        headers?   : Record<string, string>
        protocols? : string | string[]
    }

export type WebSocketFactory = ( url: string, options? : WebSocketFactoryOptions ) => WebSocketLike;

export type RealtimeModality = 'text' | 'audio';

export type RealtimeConfig =
    {
        provider          : string
        model             : string
        apiKey?           : string
        apiKeyEnvVar?     : string
        baseUrl?          : string
        systemPrompt?     : string
        tools?            : ToolDefinition[]
        voice?            : string
        modalities?       : RealtimeModality[]
        webSocketFactory? : WebSocketFactory
        vendorOptions?    : Record<string, unknown>
    }

export type RealtimeEvent =
    | { type : 'session.ready', sessionId? : string, raw? : unknown }
    | { type : 'text.delta', delta : string, raw? : unknown }
    | { type : 'audio.delta', audio : Uint8Array, mimeType : string, raw? : unknown }
    | { type : 'tool.call', call : ToolCall, raw? : unknown }
    | { type : 'turn.complete', raw? : unknown }
    | { type : 'interrupted', raw? : unknown }
    | { type : 'error', error : Error, raw? : unknown }
    | { type : 'close', code? : number, reason? : string }

export type RealtimeSession =
    {
        readonly provider : string
        readonly model    : string
        sendText( text: string ) : Promise<void>
        sendAudio( audio: Uint8Array, mimeType? : string ) : Promise<void>
        sendToolResult( result: ToolCallResult ) : Promise<void>
        interrupt() : Promise<void>
        events() : AsyncIterable<RealtimeEvent>
        close() : Promise<void>
    }
