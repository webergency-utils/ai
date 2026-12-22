import { describe, it, expect, afterEach } from 'vitest';
import {
    AsyncEventQueue,
    GeminiLiveSession,
    OpenAIRealtimeSession,
    createRealtimeSession,
    extractErrorMessage,
    extractMessageData,
    resolveWebSocket,
    safeParseJson,
    type RealtimeEvent,
    type WebSocketEventListener,
    type WebSocketFactoryOptions,
    type WebSocketLike
} from '../../src/realtime/index.js';
import { AIError, CapabilityError, ProviderError } from '../../src/core/error.js';

class MockWebSocket implements WebSocketLike
{
    public readyState = 0;
    public readonly sent: string[] = [];
    public closedWith?: { code? : number, reason? : string };
    public readonly url: string;
    public readonly options?: WebSocketFactoryOptions;
    public onopen?: WebSocketEventListener | null = null;
    public onmessage?: WebSocketEventListener | null = null;
    public onerror?: WebSocketEventListener | null = null;
    public onclose?: WebSocketEventListener | null = null;
    readonly #listeners = new Map<string, WebSocketEventListener[]>();
    readonly #useListeners: boolean;

    constructor( url: string, options?: WebSocketFactoryOptions, useListeners: boolean = true )
    {
        this.url = url;
        this.options = options;
        this.#useListeners = useListeners;

        if( useListeners )
        {
            this.addEventListener = ( type: string, listener: WebSocketEventListener ): void =>
            {
                const list = this.#listeners.get( type ) ?? [];
                list.push( listener );
                this.#listeners.set( type, list );
            };
        }
    }

    public addEventListener?: ( type: string, listener: WebSocketEventListener ) => void;

    public send( data: string | Uint8Array | ArrayBuffer ): void
    {
        this.sent.push( typeof data === 'string' ? data : new TextDecoder().decode( data ) );
    }

    public close( code?: number, reason?: string ): void
    {
        this.readyState = 3;
        this.closedWith = { code, reason };
    }

    public emit( type: string, event?: unknown ): void
    {
        if( type === 'open' )
        {
            this.readyState = 1;
        }

        if( this.#useListeners )
        {
            for( const listener of this.#listeners.get( type ) ?? [] )
            {
                listener( event );
            }

            return;
        }

        if( type === 'open' ){this.onopen?.( event );}
        else if( type === 'message' ){this.onmessage?.( event );}
        else if( type === 'error' ){this.onerror?.( event );}
        else if( type === 'close' ){this.onclose?.( event );}
    }
}

async function collectEvents( iterable: AsyncIterable<RealtimeEvent>, count: number ): Promise<RealtimeEvent[]>
{
    const items: RealtimeEvent[] = [];

    for await ( const item of iterable )
    {
        items.push( item );

        if( items.length >= count ){break;}
    }

    return items;
}

describe( 'realtime helpers', () =>
{
    const originalWS = ( globalThis as { WebSocket? : unknown } ).WebSocket;

    afterEach( () =>
    {
        if( originalWS === undefined )
        {
            delete ( globalThis as { WebSocket? : unknown } ).WebSocket;
        }
        else
        {
            ( globalThis as { WebSocket? : unknown } ).WebSocket = originalWS;
        }
    } );

    it( 'throws REALTIME_WEBSOCKET_UNAVAILABLE when neither factory nor global WebSocket exists', () =>
    {
        delete ( globalThis as { WebSocket? : unknown } ).WebSocket;

        try
        {
            resolveWebSocket( 'wss://example.test', {} );
            expect.unreachable( 'Expected resolveWebSocket to throw' );
        }
        catch( error )
        {
            expect( error ).toBeInstanceOf( AIError );
            expect( ( error as AIError ).code ).toBe( 'REALTIME_WEBSOCKET_UNAVAILABLE' );
        }
    } );

    it( 'uses global WebSocket fallback when available', () =>
    {
        class FakeGlobalWS extends MockWebSocket
        {
            constructor( url: string, protocols?: string | string[] )
            {
                super( url, { protocols } );
            }
        }

        ( globalThis as { WebSocket? : unknown } ).WebSocket = FakeGlobalWS;
        const ws = resolveWebSocket( 'wss://global.test', { protocols : 'realtime' } );

        expect( ws ).toBeInstanceOf( FakeGlobalWS );
    } );

    it( 'supports AsyncEventQueue push, waiters, and close semantics', async () =>
    {
        const queue = new AsyncEventQueue<number>();
        const iter = queue[Symbol.asyncIterator]();

        queue.push( 1 );
        expect( await iter.next() ).toEqual( { value : 1, done : false } );

        const waiting = iter.next();
        queue.push( 2 );
        expect( await waiting ).toEqual( { value : 2, done : false } );

        const waitingOnClose = iter.next();
        queue.close();
        queue.close();
        queue.push( 3 );
        expect( queue.closed ).toBe( true );
        expect( await waitingOnClose ).toEqual( { value : undefined, done : true } );
        expect( await iter.next() ).toEqual( { value : undefined, done : true } );
    } );

    it( 'extracts message data, parses json, and formats error messages', () =>
    {
        expect( extractMessageData( 'raw' ) ).toBe( 'raw' );
        expect( extractMessageData( { data : 'str' } ) ).toBe( 'str' );
        expect( extractMessageData( { data : new Uint8Array( [ 65, 66 ] ) } ) ).toBe( 'AB' );
        expect( extractMessageData( { data : new Uint8Array( [ 67, 68 ] ).buffer } ) ).toBe( 'CD' );
        expect( extractMessageData( { data : 42 } ) ).toBeNull();
        expect( extractMessageData( null ) ).toBeNull();

        expect( safeParseJson( '{"ok":true}' ) ).toEqual( { ok : true } );
        expect( safeParseJson( '[1,2]' ) ).toBeNull();
        expect( safeParseJson( '{bad' ) ).toBeNull();

        expect( extractErrorMessage( 'boom' ) ).toBe( 'boom' );
        expect( extractErrorMessage( { message : 'msg' } ) ).toBe( 'msg' );
        expect( extractErrorMessage( { error : 'err' } ) ).toBe( 'err' );
        expect( extractErrorMessage( {} ) ).toBe( 'Unknown realtime error' );
    } );
} );

describe( 'realtime sessions', () =>
{
    it( 'rejects unsupported providers in createRealtimeSession', () =>
    {
        expect( () => createRealtimeSession( { provider : 'anthropic', model : 'claude' } ) ).toThrow( CapabilityError );
    } );

    it( 'runs Gemini Live handshake, streaming, tool call, interrupt, error, and close', async () =>
    {
        let socket!: MockWebSocket;
        const session = createRealtimeSession( {
            provider         : 'gemini',
            model            : 'gemini-3.8-flash-live',
            apiKey           : 'gem-key',
            systemPrompt     : 'Be concise',
            voice            : 'Puck',
            modalities       : [ 'text', 'audio' ],
            tools            : [ { name : 'lookup', description : 'Look up data', parameters : { type : 'object' } } ],
            vendorOptions    : { custom : 1 },
            webSocketFactory : ( url, options ) =>
            {
                socket = new MockWebSocket( url, options, true );

                return socket;
            }
        } );

        expect( session ).toBeInstanceOf( GeminiLiveSession );
        expect( socket.url ).toContain( '?key=gem-key' );

        const textPromise = session.sendText( 'hello' );
        socket.emit( 'open' );
        await textPromise;

        const setupFrame = JSON.parse( socket.sent[0] );
        expect( setupFrame.setup.model ).toBe( 'models/gemini-3.8-flash-live' );
        expect( setupFrame.setup.generationConfig.responseModalities ).toEqual( [ 'TEXT', 'AUDIO' ] );
        expect( setupFrame.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName ).toBe( 'Puck' );
        expect( setupFrame.setup.systemInstruction.parts[0].text ).toBe( 'Be concise' );
        expect( setupFrame.setup.tools[0].functionDeclarations[0].name ).toBe( 'lookup' );
        expect( setupFrame.setup.custom ).toBe( 1 );

        expect( JSON.parse( socket.sent[1] ).clientContent.turns[0].parts[0].text ).toBe( 'hello' );

        await session.sendAudio( new Uint8Array( [ 1, 2, 3 ] ) );
        expect( JSON.parse( socket.sent[2] ).realtimeInput.audio.data ).toBe( 'AQID' );

        await session.sendToolResult( { toolCallId : 'tc-1', name : 'lookup', result : { ok : true }, isError : true } );
        expect( JSON.parse( socket.sent[3] ).toolResponse.functionResponses[0].response.isError ).toBe( true );

        await session.interrupt();
        expect( JSON.parse( socket.sent[4] ).clientContent.turnComplete ).toBe( true );

        socket.emit( 'message', { data : JSON.stringify( { setupComplete : {} } ) } );
        socket.emit( 'message', {
            data : JSON.stringify( {
                serverContent : {
                    modelTurn : {
                        parts : [
                            { text : 'Hi' },
                            { inlineData : { mimeType : 'audio/pcm', data : 'BAUG' } }
                        ]
                    },
                    interrupted  : true,
                    turnComplete : true
                }
            } )
        } );
        socket.emit( 'message', {
            data : JSON.stringify( {
                toolCall : { functionCalls : [ { id : 'tc-2', name : 'lookup', args : { q : 'test' } } ] }
            } )
        } );
        socket.emit( 'message', { data : JSON.stringify( { error : { message : 'rate limited' } } ) } );
        socket.emit( 'message', { data : 'not-json' } );
        socket.emit( 'message', { data : 123 } );
        socket.emit( 'error', new Error( 'socket boom' ) );
        socket.emit( 'close', { code : 1001, reason : 'bye' } );

        const received: RealtimeEvent[] = [];

        for await ( const event of session.events() )
        {
            received.push( event );
        }

        const types = received.map( ( e ) => {return e.type;} );
        expect( types ).toEqual( [
            'interrupted',
            'session.ready',
            'text.delta',
            'audio.delta',
            'interrupted',
            'turn.complete',
            'tool.call',
            'error',
            'error',
            'error',
            'close'
        ] );
        expect( received[2] ).toMatchObject( { type : 'text.delta', delta : 'Hi' } );
        expect( received[3] ).toMatchObject( { type : 'audio.delta', mimeType : 'audio/pcm' } );
        expect( received[6] ).toMatchObject( { type : 'tool.call', call : { id : 'tc-2', name : 'lookup', arguments : { q : 'test' } } } );
        expect( ( received[7] as { error : Error } ).error ).toBeInstanceOf( ProviderError );
        expect( ( received[9] as { error : Error } ).error.message ).toBe( 'socket boom' );
        expect( received[10] ).toEqual( { type : 'close', code : 1001, reason : 'bye' } );

        await session.close();
    } );

    it( 'runs Gemini Live close path with on* handlers and custom baseUrl', async () =>
    {
        let socket!: MockWebSocket;
        const session = new GeminiLiveSession( {
            provider         : 'gemini',
            model            : 'models/live-custom',
            baseUrl          : 'wss://proxy.test/live?key=preset',
            webSocketFactory : ( url, options ) =>
            {
                socket = new MockWebSocket( url, options, false );

                return socket;
            }
        } );

        expect( socket.url ).toBe( 'wss://proxy.test/live?key=preset' );
        socket.emit( 'open' );
        socket.emit( 'error', { message : 'non-error' } );
        await session.close();

        const events = await collectEvents( session.events(), 5 );
        expect( events.map( ( e ) => {return e.type;} ) ).toEqual( [ 'error', 'close' ] );
    } );

    it( 'runs OpenAI Realtime handshake, streaming, tool call, interrupt, error, and close', async () =>
    {
        let socket!: MockWebSocket;
        const session = createRealtimeSession( {
            provider         : 'openai',
            model            : 'gpt-4o-realtime-preview',
            apiKey           : 'oai-key',
            systemPrompt     : 'Speak clearly',
            voice            : 'verse',
            modalities       : [ 'text', 'audio' ],
            tools            : [ { name : 'weather', description : 'Get weather', parameters : { type : 'object' } } ],
            vendorOptions    : { turn_detection : null },
            webSocketFactory : ( url, options ) =>
            {
                socket = new MockWebSocket( url, options, true );

                return socket;
            }
        } );

        expect( session ).toBeInstanceOf( OpenAIRealtimeSession );
        expect( socket.url ).toContain( 'model=gpt-4o-realtime-preview' );
        expect( socket.options?.headers ).toEqual( {
            Authorization : 'Bearer oai-key',
            'OpenAI-Beta' : 'realtime=v1'
        } );

        const sendPromise = session.sendText( 'What is the weather?' );
        socket.emit( 'open' );
        await sendPromise;

        const updateFrame = JSON.parse( socket.sent[0] );
        expect( updateFrame.type ).toBe( 'session.update' );
        expect( updateFrame.session.instructions ).toBe( 'Speak clearly' );
        expect( updateFrame.session.voice ).toBe( 'verse' );
        expect( updateFrame.session.tools[0].name ).toBe( 'weather' );
        expect( updateFrame.session.turn_detection ).toBeNull();

        expect( JSON.parse( socket.sent[1] ).type ).toBe( 'conversation.item.create' );
        expect( JSON.parse( socket.sent[2] ).type ).toBe( 'response.create' );

        await session.sendAudio( new Uint8Array( [ 5, 6, 7 ] ) );
        expect( JSON.parse( socket.sent[3] ) ).toEqual( { type : 'input_audio_buffer.append', audio : 'BQYH' } );

        await session.sendToolResult( { toolCallId : 'call_1', name : 'weather', result : 'Sunny' } );
        expect( JSON.parse( socket.sent[4] ).item.output ).toBe( 'Sunny' );
        await session.sendToolResult( { toolCallId : 'call_2', name : 'weather', result : { temp : 22 } } );
        expect( JSON.parse( socket.sent[6] ).item.output ).toBe( '{"temp":22}' );

        await session.interrupt();
        expect( JSON.parse( socket.sent[8] ) ).toEqual( { type : 'response.cancel' } );

        socket.emit( 'message', { data : JSON.stringify( { type : 'session.created', session : { id : 'sess_1' } } ) } );
        socket.emit( 'message', { data : JSON.stringify( { type : 'response.text.delta', delta : 'Sun' } ) } );
        socket.emit( 'message', { data : JSON.stringify( { type : 'response.audio.delta', delta : 'AQID' } ) } );
        socket.emit( 'message', {
            data : JSON.stringify( {
                type      : 'response.function_call_arguments.done',
                call_id   : 'call_1',
                name      : 'weather',
                arguments : '{"city":"Prague"}'
            } )
        } );
        socket.emit( 'message', {
            data : JSON.stringify( {
                type      : 'response.function_call_arguments.done',
                item_id   : 'item_2',
                name      : 'weather',
                arguments : { city : 'Brno' }
            } )
        } );
        socket.emit( 'message', {
            data : JSON.stringify( {
                type      : 'response.function_call_arguments.done',
                arguments : 42
            } )
        } );
        socket.emit( 'message', { data : JSON.stringify( { type : 'response.cancelled' } ) } );
        socket.emit( 'message', { data : JSON.stringify( { type : 'response.done' } ) } );
        socket.emit( 'message', { data : JSON.stringify( { type : 'error', error : { message : 'bad frame' } } ) } );
        socket.emit( 'message', { data : 'invalid-json' } );
        socket.emit( 'error', { message : 'ws err' } );
        socket.emit( 'close', { code : 1000, reason : 'done' } );

        const received: RealtimeEvent[] = [];

        for await ( const event of session.events() )
        {
            received.push( event );
        }

        expect( received.map( ( e ) => {return e.type;} ) ).toEqual( [
            'interrupted',
            'session.ready',
            'text.delta',
            'audio.delta',
            'tool.call',
            'tool.call',
            'tool.call',
            'interrupted',
            'turn.complete',
            'error',
            'error',
            'error',
            'close'
        ] );
        expect( received[1] ).toMatchObject( { type : 'session.ready', sessionId : 'sess_1' } );
        expect( received[2] ).toMatchObject( { type : 'text.delta', delta : 'Sun' } );
        expect( received[3] ).toMatchObject( { type : 'audio.delta', mimeType : 'audio/pcm;rate=24000' } );
        expect( received[4] ).toMatchObject( { type : 'tool.call', call : { id : 'call_1', name : 'weather', arguments : { city : 'Prague' } } } );
        expect( received[5] ).toMatchObject( { type : 'tool.call', call : { id : 'item_2', name : 'weather', arguments : { city : 'Brno' } } } );
        expect( received[6] ).toMatchObject( { type : 'tool.call', call : { id : '', name : '', arguments : {} } } );
        expect( ( received[9] as { error : Error } ).error ).toBeInstanceOf( ProviderError );
        expect( received[12] ).toEqual( { type : 'close', code : 1000, reason : 'done' } );

        await session.close();
    } );

    it( 'runs OpenAI Realtime close path with custom baseUrl and missing apiKey', async () =>
    {
        let socket!: MockWebSocket;
        const session = new OpenAIRealtimeSession( {
            provider         : 'openai',
            model            : 'gpt-4o-realtime-preview',
            baseUrl          : 'wss://proxy.test/rt?model=custom',
            webSocketFactory : ( url, options ) =>
            {
                socket = new MockWebSocket( url, options, false );

                return socket;
            }
        } );

        expect( socket.url ).toBe( 'wss://proxy.test/rt?model=custom' );
        expect( socket.options?.headers ).toEqual( { 'OpenAI-Beta' : 'realtime=v1' } );
        socket.emit( 'open' );
        socket.emit( 'error', new Error( 'fatal' ) );
        await session.close();

        const events = await collectEvents( session.events(), 5 );
        expect( events.map( ( e ) => {return e.type;} ) ).toEqual( [ 'error', 'close' ] );
    } );

    it( 'throws REALTIME_CLOSED when sending after close or when closed before open', async () =>
    {
        let gemSocket!: MockWebSocket;
        const gemSession = new GeminiLiveSession( {
            provider         : 'gemini',
            model            : 'gemini-3.8-flash-live',
            webSocketFactory : ( url, options ) =>
            {
                gemSocket = new MockWebSocket( url, options, true );

                return gemSocket;
            }
        } );

        const pendingGem = gemSession.sendText( 'never sent' );
        gemSocket.emit( 'close', { code : 1006, reason : 'dropped' } );
        await expect( pendingGem ).rejects.toMatchObject( { code : 'REALTIME_CLOSED' } );
        await expect( gemSession.sendAudio( new Uint8Array( [ 1 ] ) ) ).rejects.toMatchObject( { code : 'REALTIME_CLOSED' } );

        let oaiSocket!: MockWebSocket;
        const oaiSession = new OpenAIRealtimeSession( {
            provider         : 'openai',
            model            : 'gpt-realtime',
            webSocketFactory : ( url, options ) =>
            {
                oaiSocket = new MockWebSocket( url, options, true );

                return oaiSocket;
            }
        } );

        oaiSocket.emit( 'open' );
        await oaiSession.close();
        await expect( oaiSession.sendText( 'after close' ) ).rejects.toMatchObject( { code : 'REALTIME_CLOSED' } );
        await expect( oaiSession.interrupt() ).rejects.toMatchObject( { code : 'REALTIME_CLOSED' } );
    } );

    it( 'uses GA headers, session.update shape, and output_* events for gpt-realtime', async () =>
    {
        let socket!: MockWebSocket;
        const session = createRealtimeSession( {
            provider         : 'openai',
            model            : 'gpt-realtime',
            apiKey           : 'oai-ga-key',
            systemPrompt     : 'Be brief',
            voice            : 'marin',
            modalities       : [ 'text', 'audio' ],
            webSocketFactory : ( url, options ) =>
            {
                socket = new MockWebSocket( url, options, true );

                return socket;
            }
        } );

        expect( socket.options?.headers ).toEqual( { Authorization : 'Bearer oai-ga-key' } );

        socket.emit( 'open' );
        const updateFrame = JSON.parse( socket.sent[0] );

        expect( updateFrame ).toEqual( {
            type    : 'session.update',
            session : {
                type              : 'realtime',
                output_modalities : [ 'text', 'audio' ],
                instructions      : 'Be brief',
                audio             : {
                    output : { voice : 'marin' }
                }
            }
        } );

        socket.emit( 'message', { data : JSON.stringify( { type : 'response.output_text.delta', delta : 'Hi' } ) } );
        socket.emit( 'message', { data : JSON.stringify( { type : 'response.output_audio_transcript.delta', delta : ' there' } ) } );
        socket.emit( 'message', { data : JSON.stringify( { type : 'response.output_audio.delta', delta : 'AQID' } ) } );
        await session.close();

        const events = await collectEvents( session.events(), 5 );

        expect( events.map( ( e ) => {return e.type;} ) ).toEqual( [ 'text.delta', 'text.delta', 'audio.delta', 'close' ] );
        expect( events[0] ).toMatchObject( { type : 'text.delta', delta : 'Hi' } );
        expect( events[1] ).toMatchObject( { type : 'text.delta', delta : ' there' } );
        expect( events[2] ).toMatchObject( { type : 'audio.delta', mimeType : 'audio/pcm;rate=24000' } );
    } );
} );
