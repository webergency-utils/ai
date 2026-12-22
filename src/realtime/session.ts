import { AIError } from '../core/error.js';
import type { RealtimeConfig, WebSocketFactory, WebSocketFactoryOptions, WebSocketLike } from './types.js';

export const WS_OPEN = 1;

export type WebSocketHandlers =
    {
        onOpen    : () => void
        onMessage : ( event: unknown ) => void
        onError   : ( event: unknown ) => void
        onClose   : ( event: unknown ) => void
    }

export class AsyncEventQueue<T> implements AsyncIterable<T>
{
    readonly #queue   : T[] = [];
    readonly #waiters : Array<( value: IteratorResult<T> ) => void> = [];
    #closed           = false;

    public get closed(): boolean
    {
        return this.#closed;
    }

    public push( item: T ): void
    {
        if( this.#closed ){return;}

        const waiter = this.#waiters.shift();

        if( waiter )
        {
            waiter( { value : item, done : false } );

            return;
        }

        this.#queue.push( item );
    }

    public close(): void
    {
        if( this.#closed ){return;}

        this.#closed = true;

        while( this.#waiters.length > 0 )
        {
            const waiter = this.#waiters.shift()!;

            waiter( { value : undefined as T, done : true } );
        }
    }

    public [Symbol.asyncIterator](): AsyncIterator<T>
    {
        return {
            next : (): Promise<IteratorResult<T>> =>
            {
                if( this.#queue.length > 0 )
                {
                    return Promise.resolve( { value : this.#queue.shift()!, done : false } );
                }

                if( this.#closed )
                {
                    return Promise.resolve( { value : undefined as T, done : true } );
                }

                return new Promise<IteratorResult<T>>( ( resolve ) =>
                {
                    this.#waiters.push( resolve );
                } );
            }
        };
    }
}

export function resolveWebSocket(
    url: string,
    options: WebSocketFactoryOptions,
    factory?: WebSocketFactory
): WebSocketLike
{
    if( factory )
    {
        return factory( url, options );
    }

    const globalWS = ( globalThis as { WebSocket? : new ( wsUrl: string, protocols? : string | string[] ) => WebSocketLike } ).WebSocket;

    if( typeof globalWS !== 'function' )
    {
        throw new AIError(
            'No WebSocket implementation available; provide config.webSocketFactory in runtimes without global WebSocket',
            'REALTIME_WEBSOCKET_UNAVAILABLE'
        );
    }

    return new globalWS( url, options.protocols );
}

export function bindWebSocketEvents( ws: WebSocketLike, handlers: WebSocketHandlers ): void
{
    if( typeof ws.addEventListener === 'function' )
    {
        ws.addEventListener( 'open', () => {handlers.onOpen();} );
        ws.addEventListener( 'message', ( event ) => {handlers.onMessage( event );} );
        ws.addEventListener( 'error', ( event ) => {handlers.onError( event );} );
        ws.addEventListener( 'close', ( event ) => {handlers.onClose( event );} );

        return;
    }

    ws.onopen = () => {handlers.onOpen();};
    ws.onmessage = ( event ) => {handlers.onMessage( event );};
    ws.onerror = ( event ) => {handlers.onError( event );};
    ws.onclose = ( event ) => {handlers.onClose( event );};
}

export function extractMessageData( event: unknown ): string | null
{
    if( typeof event === 'string' ){return event;}

    if( !event || typeof event !== 'object' ){return null;}

    const data = ( event as { data? : unknown } ).data;

    if( typeof data === 'string' ){return data;}

    if( data instanceof Uint8Array )
    {
        return new TextDecoder().decode( data );
    }

    if( data instanceof ArrayBuffer )
    {
        return new TextDecoder().decode( new Uint8Array( data ) );
    }

    return null;
}

export function safeParseJson( text: string ): Record<string, unknown> | null
{
    try
    {
        const parsed = JSON.parse( text ) as unknown;

        if( parsed && typeof parsed === 'object' && !Array.isArray( parsed ) )
        {
            return parsed as Record<string, unknown>;
        }

        return null;
    }
    catch( _error )
    {
        return null;
    }
}

export function encodeBase64( bytes: Uint8Array ): string
{
    const chunkSize = 0x8000;
    let binary = '';

    for( let i = 0; i < bytes.length; i += chunkSize )
    {
        const slice = bytes.subarray( i, i + chunkSize );

        binary += String.fromCharCode( ...slice );
    }

    return btoa( binary );
}

export function decodeBase64( value: string ): Uint8Array
{
    const binary = atob( value );
    const bytes = new Uint8Array( binary.length );

    for( let i = 0; i < binary.length; i++ )
    {
        bytes[i] = binary.charCodeAt( i );
    }

    return bytes;
}

export function resolveRealtimeApiKey( config: RealtimeConfig, defaultEnvVar: string ): string
{
    if( config.apiKey ){return config.apiKey;}

    const envVar = config.apiKeyEnvVar ?? defaultEnvVar;

    if( typeof process !== 'undefined' && process.env && process.env[envVar] )
    {
        return process.env[envVar]!;
    }

    return '';
}

export function extractErrorMessage( value: unknown ): string
{
    if( typeof value === 'string' ){return value;}

    if( value && typeof value === 'object' )
    {
        const record = value as { message? : unknown, error? : unknown };

        if( typeof record.message === 'string' ){return record.message;}

        if( typeof record.error === 'string' ){return record.error;}
    }

    return 'Unknown realtime error';
}
