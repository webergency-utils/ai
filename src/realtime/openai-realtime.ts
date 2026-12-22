import type { ToolCallResult } from '../core/types.js';
import { AIError, ProviderError } from '../core/error.js';
import {
    AsyncEventQueue,
    WS_OPEN,
    bindWebSocketEvents,
    decodeBase64,
    encodeBase64,
    extractErrorMessage,
    extractMessageData,
    resolveRealtimeApiKey,
    resolveWebSocket,
    safeParseJson
} from './session.js';
import type { RealtimeConfig, RealtimeEvent, RealtimeSession, WebSocketLike } from './types.js';

const DEFAULT_OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime';

function parseToolArgs( rawArgs: unknown ): Record<string, unknown>
{
    if( typeof rawArgs === 'string' )
    {
        return safeParseJson( rawArgs ) ?? {};
    }

    if( rawArgs && typeof rawArgs === 'object' && !Array.isArray( rawArgs ) )
    {
        return rawArgs as Record<string, unknown>;
    }

    return {};
}

export class OpenAIRealtimeSession implements RealtimeSession
{
    public readonly provider : string;
    public readonly model    : string;
    readonly #config         : RealtimeConfig;
    readonly #ws             : WebSocketLike;
    readonly #events         = new AsyncEventQueue<RealtimeEvent>();
    readonly #openPromise    : Promise<void>;
    readonly #isPreview      : boolean;
    #resolveOpen!            : () => void;
    #closeEmitted            = false;

    constructor( config: RealtimeConfig )
    {
        this.provider = config.provider;
        this.model = config.model;
        this.#config = config;
        this.#isPreview = /-preview\b/i.test( config.model );

        const apiKey = resolveRealtimeApiKey( config, 'OPENAI_API_KEY' );
        const base = config.baseUrl ?? DEFAULT_OPENAI_REALTIME_URL;
        const separator = base.includes( '?' ) ? '&' : '?';
        const url = base.includes( 'model=' )
            ? base
            : `${base}${separator}model=${encodeURIComponent( config.model )}`;
        const headers: Record<string, string> = {};

        if( this.#isPreview )
        {
            headers['OpenAI-Beta'] = 'realtime=v1';
        }

        if( apiKey )
        {
            headers.Authorization = `Bearer ${apiKey}`;
        }

        this.#openPromise = new Promise<void>( ( resolve ) =>
        {
            this.#resolveOpen = resolve;
        } );

        this.#ws = resolveWebSocket( url, { headers }, config.webSocketFactory );
        bindWebSocketEvents( this.#ws, {
            onOpen    : () => {this.#handleOpen();},
            onMessage : ( event ) => {this.#handleMessage( event );},
            onError   : ( event ) => {this.#handleError( event );},
            onClose   : ( event ) => {this.#handleClose( event );}
        } );
    }

    public async sendText( text: string ): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( {
            type : 'conversation.item.create',
            item : {
                type    : 'message',
                role    : 'user',
                content : [ { type : 'input_text', text } ]
            }
        } );
        this.#sendJson( { type : 'response.create' } );
    }

    public async sendAudio( audio: Uint8Array ): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( {
            type  : 'input_audio_buffer.append',
            audio : encodeBase64( audio )
        } );
    }

    public async sendToolResult( result: ToolCallResult ): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( {
            type : 'conversation.item.create',
            item : {
                type    : 'function_call_output',
                call_id : result.toolCallId,
                output  : typeof result.result === 'string'
                    ? result.result
                    : JSON.stringify( result.result )
            }
        } );
        this.#sendJson( { type : 'response.create' } );
    }

    public async interrupt(): Promise<void>
    {
        await this.#ensureOpen();
        this.#sendJson( { type : 'response.cancel' } );
        this.#events.push( { type : 'interrupted' } );
    }

    public events(): AsyncIterable<RealtimeEvent>
    {
        return this.#events;
    }

    public async close(): Promise<void>
    {
        if( this.#closeEmitted ){return;}

        this.#ws.close( 1000, 'client_close' );
        this.#emitClose();
    }

    async #ensureOpen(): Promise<void>
    {
        if( this.#closeEmitted )
        {
            throw new AIError( 'Realtime session is closed', 'REALTIME_CLOSED' );
        }

        if( this.#ws.readyState === WS_OPEN )
        {
            return;
        }

        await this.#openPromise;

        if( this.#closeEmitted || this.#ws.readyState !== WS_OPEN )
        {
            throw new AIError( 'Realtime session is closed', 'REALTIME_CLOSED' );
        }
    }

    #sendJson( payload: Record<string, unknown> ): void
    {
        this.#ws.send( JSON.stringify( payload ) );
    }

    #handleOpen(): void
    {
        const session: Record<string, unknown> = this.#isPreview
            ? {
                modalities : this.#config.modalities ?? [ 'text', 'audio' ]
            }
            : {
                type : 'realtime',
                ...( this.#config.modalities ? { output_modalities : this.#config.modalities } : {} )
            };

        if( this.#config.systemPrompt )
        {
            session.instructions = this.#config.systemPrompt;
        }

        if( this.#config.voice )
        {
            if( this.#isPreview )
            {
                session.voice = this.#config.voice;
            }
            else
            {
                session.audio = {
                    output : { voice : this.#config.voice }
                };
            }
        }

        if( this.#config.tools && this.#config.tools.length > 0 )
        {
            session.tools = this.#config.tools.map( ( tool ) =>
            {
                return {
                    type        : 'function',
                    name        : tool.name,
                    description : tool.description,
                    parameters  : tool.parameters
                };
            } );
        }

        if( this.#config.vendorOptions )
        {
            Object.assign( session, this.#config.vendorOptions );
        }

        this.#sendJson( {
            type : 'session.update',
            session
        } );
        this.#resolveOpen();
    }

    #handleMessage( event: unknown ): void
    {
        const text = extractMessageData( event );

        if( text === null ){return;}

        const parsed = safeParseJson( text );

        if( !parsed )
        {
            this.#events.push( {
                type  : 'error',
                error : new AIError( 'Invalid JSON frame from OpenAI Realtime', 'REALTIME_PARSE_ERROR' ),
                raw   : text
            } );

            return;
        }

        const eventType = parsed.type;

        if( eventType === 'session.created' )
        {
            const sessionId = ( parsed.session as { id? : string } | undefined )?.id;

            this.#events.push( {
                type : 'session.ready',
                ...( sessionId ? { sessionId } : {} ),
                raw  : parsed
            } );

            return;
        }

        if( eventType === 'response.output_text.delta'
            || eventType === 'response.text.delta'
            || eventType === 'response.output_audio_transcript.delta'
            || eventType === 'response.audio_transcript.delta' )
        {
            this.#events.push( {
                type  : 'text.delta',
                delta : String( parsed.delta ?? '' ),
                raw   : parsed
            } );

            return;
        }

        if( eventType === 'response.output_audio.delta' || eventType === 'response.audio.delta' )
        {
            if( typeof parsed.delta === 'string' )
            {
                this.#events.push( {
                    type     : 'audio.delta',
                    audio    : decodeBase64( parsed.delta ),
                    mimeType : 'audio/pcm;rate=24000',
                    raw      : parsed
                } );
            }

            return;
        }

        if( eventType === 'response.function_call_arguments.done' )
        {
            this.#events.push( {
                type : 'tool.call',
                call : {
                    id        : String( parsed.call_id ?? parsed.item_id ?? '' ),
                    name      : String( parsed.name ?? '' ),
                    arguments : parseToolArgs( parsed.arguments )
                },
                raw : parsed
            } );

            return;
        }

        if( eventType === 'response.done' )
        {
            this.#events.push( { type : 'turn.complete', raw : parsed } );

            return;
        }

        if( eventType === 'response.cancelled' )
        {
            this.#events.push( { type : 'interrupted', raw : parsed } );

            return;
        }

        if( eventType === 'error' )
        {
            this.#events.push( {
                type  : 'error',
                error : new ProviderError( this.provider, extractErrorMessage( parsed.error ), 500, parsed.error ),
                raw   : parsed
            } );
        }
    }

    #handleError( event: unknown ): void
    {
        const errorValue = event instanceof Error
            ? event
            : new ProviderError( this.provider, extractErrorMessage( event ), 500, event );

        this.#events.push( {
            type  : 'error',
            error : errorValue,
            raw   : event
        } );
    }

    #handleClose( event: unknown ): void
    {
        const closeEvent = event && typeof event === 'object'
            ? event as { code? : number, reason? : string }
            : {};

        this.#emitClose( closeEvent.code, closeEvent.reason );
    }

    #emitClose( code?: number, reason?: string ): void
    {
        if( this.#closeEmitted ){return;}

        this.#closeEmitted = true;
        this.#resolveOpen();
        this.#events.push( {
            type : 'close',
            ...( code !== undefined ? { code } : {} ),
            ...( reason !== undefined ? { reason } : {} )
        } );
        this.#events.close();
    }
}
