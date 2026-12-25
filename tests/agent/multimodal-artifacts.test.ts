import { describe, it, expect } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { createTool, toolOutput, isToolOutput } from '../../src/agent/tool.js';
import { offloadToolOutput } from '../../src/agent/artifacts.js';
import type { AgentEvent } from '../../src/agent/events.js';
import { MemoryFileStore } from '../../src/storage/file.js';
import { createMockModel } from '../../src/testing/index.js';
import type { ChatMessage, MessageAttachment } from '../../src/core/types.js';
import { OpenAIProviderAdapter } from '../../src/providers/openai.js';
import { OpenAIResponsesAdapter } from '../../src/providers/openai-responses.js';
import { AnthropicProviderAdapter } from '../../src/providers/anthropic.js';
import { GeminiProviderAdapter } from '../../src/providers/gemini.js';
import { GeminiInteractionsAdapter } from '../../src/providers/gemini-interactions.js';

const pngAttachment: MessageAttachment = {
    type     : 'image',
    mimeType : 'image/png',
    data     : Buffer.from( [ 137, 80, 78, 71 ] ).toString( 'base64' )
};

describe( 'multimodal tool outputs, progress events, and artifact offloading', () =>
{
    it( 'identifies branded toolOutput values and ignores plain objects', () =>
    {
        const out = toolOutput( { text : 'shot', attachments : [ pngAttachment ], isError : false } );

        expect( isToolOutput( out ) ).toBe( true );
        expect( isToolOutput( { text : 'plain' } ) ).toBe( false );
        expect( isToolOutput( null ) ).toBe( false );
    } );

    it( 'propagates multimodal tool attachments, emits tool:progress, and offloads oversized outputs to IFileStore', async () =>
    {
        const fileStore = new MemoryFileStore();
        const bigLog = `HEAD_MARKER\n${'x'.repeat( 200 )}\nTAIL_MARKER`;
        const seenMessages: ChatMessage[][] = [];

        const screenshotTool = createTool( {
            name        : 'screenshot',
            description : 'Take screenshot',
            parameters  : {},
            execute     : async ( _args, _ctx, opts ) =>
            {
                opts?.reportProgress?.( { message : 'capturing', percent : 50, current : 1, total : 2 } );
                opts?.reportProgress?.( { message : 'done', percent : 100, current : 2, total : 2 } );

                return toolOutput( {
                    text        : bigLog,
                    attachments : [ pngAttachment ]
                } );
            }
        } );

        const model = createMockModel( {
            provider : 'openai',
            model    : 'gpt-4o',
            handler  : ( req, idx ) =>
            {
                if( idx === 0 )
                {
                    return {
                        role         : 'assistant',
                        content      : '',
                        toolCalls    : [ { id : 'tc_1', name : 'screenshot', arguments : {} } ],
                        finishReason : 'tool_calls',
                        raw          : {}
                    };
                }

                seenMessages.push( req.messages );

                return {
                    role         : 'assistant',
                    content      : 'saw screenshot',
                    finishReason : 'stop',
                    raw          : {}
                };
            }
        } );

        const agent = new Agent( {
            model,
            tools           : [ screenshotTool ],
            artifactOffload : {
                store            : fileStore,
                maxInlineChars   : 80,
                previewHeadChars : 20,
                previewTailChars : 20
            }
        } );

        const events: AgentEvent[] = [];

        for await ( const event of agent.runStream( 'capture page' ) )
        {
            events.push( event );
        }

        const progressEvents = events.filter( ( e ) => {return e.type === 'tool:progress';} );
        const offloadEvents = events.filter( ( e ) => {return e.type === 'tool:offload';} );
        const resultEvents = events.filter( ( e ) => {return e.type === 'tool:result';} );

        expect( progressEvents ).toHaveLength( 2 );
        expect( offloadEvents ).toHaveLength( 1 );
        expect( resultEvents ).toHaveLength( 1 );

        const artifactPath = offloadEvents[ 0 ]?.artifactPath as string;

        expect( artifactPath ).toContain( 'tool-artifacts/' );
        expect( resultEvents[ 0 ]?.artifactPath ).toBe( artifactPath );
        expect( resultEvents[ 0 ]?.attachments ).toEqual( [ pngAttachment ] );

        const storedBytes = await fileStore.read( artifactPath );

        expect( new TextDecoder().decode( storedBytes! ) ).toBe( bigLog );

        const toolMsg = seenMessages[ 0 ]?.find( ( m ) => {return m.role === 'tool';} );

        expect( toolMsg?.content ).toContain( 'HEAD_MARKER' );
        expect( toolMsg?.content ).toContain( 'TAIL_MARKER' );
        expect( toolMsg?.content ).toContain( artifactPath );
        expect( toolMsg?.attachments ).toEqual( [ pngAttachment ] );
    } );

    it( 'leaves small tool outputs inline without writing to fileStore', async () =>
    {
        const fileStore = new MemoryFileStore();
        const res = await offloadToolOutput(
            {
                content    : 'short output',
                threadId   : 't/1',
                runId      : 'r:1',
                toolCallId : 'tc 1',
                toolName   : 'echo'
            },
            { store : fileStore, maxInlineChars : 100 }
        );

        expect( res.offloaded ).toBe( false );
        expect( res.content ).toBe( 'short output' );
    } );

    it( 'formats multimodal tool attachments across all 5 provider wire formats', () =>
    {
        const messages: ChatMessage[] = [
            { role : 'user', content : 'take two shots' },
            {
                role      : 'assistant',
                content   : '',
                toolCalls : [
                    { id : 'c1', name : 'shot', arguments : {} },
                    { id : 'c2', name : 'text_only', arguments : {} }
                ]
            },
            {
                role        : 'tool',
                toolCallId  : 'c1',
                name        : 'shot',
                content     : 'captured',
                attachments : [ pngAttachment ]
            },
            {
                role       : 'tool',
                toolCallId : 'c2',
                name       : 'text_only',
                content    : 'ok'
            },
            { role : 'user', content : 'describe' }
        ];

        // OpenAI Chat Completions: defers synthetic user attachment message until after contiguous tool batch.
        const openai = new OpenAIProviderAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'k' } ) as any;
        const openaiFormatted = openai.formatMessages( { messages } );
        const roles = openaiFormatted.map( ( m: any ) => {return m.role;} );

        expect( roles ).toEqual( [ 'user', 'assistant', 'tool', 'tool', 'user', 'user' ] );
        expect( Array.isArray( openaiFormatted[ 4 ].content ) ).toBe( true );

        // OpenAI Responses API: multimodal function_call_output.
        const responses = new OpenAIResponsesAdapter( { provider : 'openai', model : 'gpt-4o', apiKey : 'k', api : 'responses' } ) as any;
        const respItems = responses.formatMessageItems( messages[ 2 ] );

        expect( Array.isArray( respItems[ 0 ].output ) ).toBe( true );

        // Anthropic Messages API: tool_result content blocks.
        const anthropic = new AnthropicProviderAdapter( { provider : 'anthropic', model : 'claude-sonnet-4-5', apiKey : 'k' } ) as any;
        const antPayload = anthropic.formatMessagesAndSystem( { messages } );
        const toolTurn = antPayload.messages.find( ( m: any ) => {return Array.isArray( m.content ) && m.content[ 0 ]?.type === 'tool_result';} );

        expect( Array.isArray( toolTurn.content[ 0 ].content ) ).toBe( true );

        // Gemini generateContent: inlineData appended alongside functionResponse.
        const gemini = new GeminiProviderAdapter( { provider : 'gemini', model : 'gemini-2.5-pro', apiKey : 'k' } ) as any;
        const gemPayload = gemini.formatContents( { messages } );
        const gemToolTurn = gemPayload.contents.find( ( c: any ) => {return c.parts.some( ( p: any ) => {return Boolean( p.functionResponse );} );} );

        expect( gemToolTurn.parts.some( ( p: any ) => {return Boolean( p.inlineData );} ) ).toBe( true );

        // Gemini Interactions API: image part appended alongside function_result.
        const interactions = new GeminiInteractionsAdapter( { provider : 'gemini', model : 'gemini-2.5-pro', apiKey : 'k', api : 'interactions' } ) as any;
        const intPayload = interactions.formatInput( { messages } );
        const intToolTurn = intPayload.input.find( ( c: any ) => {return c.content.some( ( p: any ) => {return p.type === 'function_result';} );} );

        expect( intToolTurn.content.some( ( p: any ) => {return p.type === 'image';} ) ).toBe( true );
    } );
} );
