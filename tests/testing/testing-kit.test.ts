import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../../src/agent/agent.js';
import type { DecisionModel, DecisionRequest, DecisionResponse } from '../../src/core/decision.js';
import { InvalidInputError } from '../../src/core/error.js';
import { NO_CAPABILITIES, type LanguageModel } from '../../src/core/protocol.js';
import type { ModelRequest, ModelResponse, ModelStreamChunk } from '../../src/core/types.js';
import { SpendTracker } from '../../src/spend/tracker.js';
import
{
    MockLanguageModel,
    RecordedLanguageModel,
    containsScorer,
    createMockModel,
    createRecordedModel,
    decisionScorer,
    exactMatchScorer,
    runEval,
    schemaScorer,
    type RecordedEntry
}
    from '../../src/testing/index.js';

function makeResponse( overrides: Partial<ModelResponse> = {} ): ModelResponse
{
    return {
        content      : 'hello world',
        role         : 'assistant',
        finishReason : 'stop',
        raw          : { ok : true },
        ...overrides
    };
}

function makeRequest( content: string = 'hi' ): ModelRequest
{
    return {
        messages : [ { role : 'user', content } ]
    };
}

async function collectStream( stream: AsyncIterable<ModelStreamChunk> ): Promise<ModelStreamChunk[]>
{
    const chunks: ModelStreamChunk[] = [];

    for await ( const chunk of stream )
    {
        chunks.push( chunk );
    }

    return chunks;
}

describe( 'MockLanguageModel', () =>
{
    let tempDir: string;

    beforeEach( async () =>
    {
        tempDir = await mkdtemp( join( tmpdir(), 'ai-mock-test-' ) );
        vi.clearAllMocks();
    } );

    afterEach( async () =>
    {
        await rm( tempDir, { recursive : true, force : true } );
    } );

    it( 'uses sensible defaults and merges partial capabilities', () =>
    {
        // Arrange
        const defaultModel = createMockModel();
        const customModel = new MockLanguageModel( {
            provider : 'test-provider',
            model    : 'test-model',
            capabilities :
                {
                    structuredOutput : true,
                    multimodal       : { image : true }
                }
        } );

        // Assert
        expect( defaultModel.provider ).toBe( 'mock' );
        expect( defaultModel.model ).toBe( 'mock-model' );
        expect( defaultModel.capabilities ).toEqual( NO_CAPABILITIES );
        expect( defaultModel.calls ).toEqual( [] );

        expect( customModel.provider ).toBe( 'test-provider' );
        expect( customModel.model ).toBe( 'test-model' );
        expect( customModel.capabilities.structuredOutput ).toBe( true );
        expect( customModel.capabilities.reasoningContent ).toBe( false );
        expect( customModel.capabilities.multimodal.image ).toBe( true );
        expect( customModel.capabilities.multimodal.audio ).toBe( false );
    } );

    it( 'returns queued responses in order, records calls, throws queued errors, and resets', async () =>
    {
        // Arrange
        const first = makeResponse( { content : 'first' } );
        const second = makeResponse( { content : 'second' } );
        const boom = new Error( 'boom' );
        const model = createMockModel( { responses : [ first ] } );

        model.enqueue( boom, second );

        // Act & Assert
        expect( await model.generate( makeRequest( 'one' ) ) ).toBe( first );
        await expect( model.generate( makeRequest( 'two' ) ) ).rejects.toThrow( 'boom' );
        expect( () => {model.assertExhausted();} ).toThrow( '1 unconsumed response(s)' );
        expect( await model.generate( makeRequest( 'three' ) ) ).toBe( second );
        expect( () => {model.assertExhausted();} ).not.toThrow();
        expect( model.calls ).toHaveLength( 3 );
        expect( model.calls[ 1 ]?.messages[ 0 ]?.content ).toBe( 'two' );

        model.enqueue( first );
        model.reset();
        expect( model.calls ).toHaveLength( 0 );
        expect( () => {model.assertExhausted();} ).not.toThrow();
    } );

    it( 'invokes handler when queue is exhausted and throws when neither queue nor handler exists', async () =>
    {
        // Arrange
        const handler = vi.fn( async ( req: ModelRequest, callIndex: number ) =>
        {
            return makeResponse( { content : `${callIndex}:${req.messages[ 0 ]?.content}` } );
        } );
        const withHandler = createMockModel( { handler } );
        const empty = createMockModel();

        // Act
        const r0 = await withHandler.generate( makeRequest( 'alpha' ) );
        const r1 = await withHandler.generate( makeRequest( 'beta' ) );

        // Assert
        expect( r0.content ).toBe( '0:alpha' );
        expect( r1.content ).toBe( '1:beta' );
        expect( handler ).toHaveBeenCalledTimes( 2 );
        await expect( empty.generate( makeRequest() ) ).rejects.toThrow( 'response queue exhausted' );
    } );

    it( 'streams reasoning slices, text slices, tool calls, and terminal metadata', async () =>
    {
        // Arrange
        const model = createMockModel( {
            chunkSize : 3,
            responses :
                [
                    makeResponse( {
                        content          : 'abcdef',
                        reasoningContent : 'think!',
                        finishReason     : 'tool_calls',
                        responseId       : 'resp_123',
                        model            : 'mock-v2',
                        providerMetadata : { trace : 'abc' },
                        structured       : { ok : true },
                        usage            : { promptTokens : 10, completionTokens : 5, totalTokens : 15 },
                        toolCalls :
                            [
                                { id : 'tc_1', name : 'lookup', arguments : { q : 'ai' }, providerMetadata : { sig : 's1' } },
                                { id : 'tc_2', name : 'ping', arguments : {} }
                            ]
                    } )
                ]
        } );

        // Act
        const chunks = await collectStream( model.stream( makeRequest() ) );

        // Assert
        expect( chunks.slice( 0, 2 ).map( ( c ) => {return c.deltaReasoningContent;} ) ).toEqual( [ 'thi', 'nk!' ] );
        expect( chunks.slice( 2, 4 ).map( ( c ) => {return c.deltaContent;} ) ).toEqual( [ 'abc', 'def' ] );
        expect( chunks[ 4 ]?.deltaToolCall ).toEqual( {
            index            : 0,
            id               : 'tc_1',
            name             : 'lookup',
            arguments        : '{"q":"ai"}',
            providerMetadata : { sig : 's1' }
        } );
        expect( chunks[ 5 ]?.deltaToolCall ).toEqual( {
            index     : 1,
            id        : 'tc_2',
            name      : 'ping',
            arguments : '{}'
        } );
        expect( chunks[ 6 ] ).toEqual( {
            deltaContent     : '',
            finishReason     : 'tool_calls',
            responseId       : 'resp_123',
            model            : 'mock-v2',
            providerMetadata : { trace : 'abc' },
            structured       : { ok : true },
            usage            : { promptTokens : 10, completionTokens : 5, totalTokens : 15 },
            toolCalls :
                [
                    { id : 'tc_1', name : 'lookup', arguments : { q : 'ai' }, providerMetadata : { sig : 's1' } },
                    { id : 'tc_2', name : 'ping', arguments : {} }
                ]
        } );
    } );

    it( 'handles empty content and non-positive or oversized chunkSize in stream()', async () =>
    {
        // Arrange
        const emptyModel = createMockModel( {
            responses : [ makeResponse( { content : '' } ) ]
        } );
        const unsplitModel = createMockModel( {
            chunkSize : 0,
            responses : [ makeResponse( { content : 'whole text' } ) ]
        } );

        // Act
        const emptyChunks = await collectStream( emptyModel.stream( makeRequest() ) );
        const unsplitChunks = await collectStream( unsplitModel.stream( makeRequest() ) );

        // Assert
        expect( emptyChunks ).toEqual( [ { deltaContent : '', finishReason : 'stop' } ] );
        expect( unsplitChunks ).toEqual(
            [
                { deltaContent : 'whole text' },
                { deltaContent : '', finishReason : 'stop' }
            ]
        );
    } );
} );

describe( 'RecordedLanguageModel', () =>
{
    let tempDir: string;

    beforeEach( async () =>
    {
        tempDir = await mkdtemp( join( tmpdir(), 'ai-recorded-test-' ) );
        vi.clearAllMocks();
    } );

    afterEach( async () =>
    {
        await rm( tempDir, { recursive : true, force : true } );
    } );

    it( 'requires inner model for record and passthrough modes', () =>
    {
        expect( () => {createRecordedModel( { mode : 'record' } );} ).toThrow( "mode 'record' requires an inner LanguageModel" );
        expect( () => {createRecordedModel( { mode : 'passthrough' } );} ).toThrow( "mode 'passthrough' requires an inner LanguageModel" );
    } );

    it( 'delegates directly in passthrough mode without recording', async () =>
    {
        // Arrange
        const inner = createMockModel( {
            responses :
                [
                    makeResponse( { content : 'gen-ok' } ),
                    makeResponse( { content : 'stream-ok' } )
                ]
        } );
        const recorded = new RecordedLanguageModel( { inner, mode : 'passthrough' } );

        // Act
        const gen = await recorded.generate( makeRequest( 'p1' ) );
        const chunks = await collectStream( recorded.stream( makeRequest( 'p2' ) ) );

        // Assert
        expect( gen.content ).toBe( 'gen-ok' );
        expect( chunks.map( ( c ) => {return c.deltaContent;} ).join( '' ) ).toBe( 'stream-ok' );
        expect( recorded.tape ).toEqual( [] );
    } );

    it( 'records generate and stream calls, scrubs secrets, persists to disk, and replays lazily', async () =>
    {
        // Arrange
        const tapePath = join( tempDir, 'nested', 'tape.json' );
        const secretKey = 'sk-testsecretvalue1234567890';
        const bearerToken = 'Bearer supersecrettoken1234';
        const bytes = new Uint8Array( [ 1, 2, 3 ] );
        const createdAt = new Date( '2026-01-01T00:00:00.000Z' );
        const inner = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            chunkSize : 5,
            responses :
                [
                    makeResponse( { content : `token ${secretKey}` } ),
                    makeResponse( { content : 'streamed!' } )
                ]
        } );
        const recorder = createRecordedModel( {
            inner,
            mode     : 'record',
            filePath : tapePath
        } );
        const controller = new AbortController();
        const requestWithSecrets: ModelRequest =
            {
                messages :
                    [
                        {
                            role        : 'user',
                            content     : `Use ${bearerToken} and ${secretKey}`,
                            attachments : [ { type : 'image', mimeType : 'image/png', data : bytes } ]
                        }
                    ],
                maxTokens : 128,
                signal    : controller.signal,
                onAttempt : () => {},
                rawOptions :
                    {
                        headers  : { authorization : bearerToken, 'x-api-key' : 'abc', 'x-custom' : 'keep' },
                        apiKey   : 'inline-secret',
                        token    : 'raw-token',
                        createdAt,
                        nullable : null,
                        flag     : true,
                        undef    : undefined,
                        fn       : () => {},
                        otherObj : new Map()
                    }
            };

        // Act
        const liveGen = await recorder.generate( requestWithSecrets );
        const liveStream = await collectStream( recorder.stream( makeRequest( 'stream me' ) ) );

        // Assert live output untouched
        expect( liveGen.content ).toBe( `token ${secretKey}` );
        expect( liveStream.map( ( c ) => {return c.deltaContent;} ).join( '' ) ).toBe( 'streamed!' );

        // Assert recorded tape is redacted
        const serializedTape = JSON.stringify( recorder.tape );

        expect( serializedTape ).not.toContain( secretKey );
        expect( serializedTape ).not.toContain( 'supersecrettoken1234' );
        expect( serializedTape ).not.toContain( 'inline-secret' );
        expect( serializedTape ).not.toContain( 'raw-token' );
        expect( serializedTape ).toContain( '[REDACTED]' );
        expect( serializedTape ).toContain( '"maxTokens":128' );
        expect( serializedTape ).toContain( '"x-custom":"keep"' );
        expect( serializedTape ).toContain( '"__type":"Uint8Array"' );

        // Replay lazily from disk with zero inner model
        const replayer = createRecordedModel( { mode : 'replay', filePath : tapePath } );
        const replayedGen = await replayer.generate( requestWithSecrets );
        const replayedStream = await collectStream( replayer.stream( makeRequest( 'stream me' ) ) );

        expect( replayedGen.content ).toBe( 'token [REDACTED]' );
        expect( replayedStream.map( ( c ) => {return c.deltaContent;} ).join( '' ) ).toBe( 'streamed!' );

        // Reset cursor and replay again
        replayer.resetCursor();
        const replayedAgain = await replayer.generate( requestWithSecrets );

        expect( replayedAgain.content ).toBe( 'token [REDACTED]' );
    } );

    it( 'supports in-memory recording with custom redact and errors when filePath missing for IO', async () =>
    {
        // Arrange
        const inner = createMockModel( {
            responses :
                [
                    makeResponse( { content : 'secret-word' } ),
                    makeResponse( { content : 'stream-secret' } )
                ]
        } );
        const recorder = createRecordedModel( {
            inner,
            mode   : 'record',
            redact : ( text ) => {return text.replaceAll( 'secret', 'HIDDEN' );}
        } );

        // Act
        await recorder.generate( makeRequest( 'secret input' ) );
        await collectStream( recorder.stream( makeRequest( 'secret stream' ) ) );

        // Assert
        expect( recorder.tape[ 0 ]?.response?.content ).toBe( 'HIDDEN-word' );
        expect( recorder.tape[ 1 ]?.chunks?.[ 0 ]?.deltaContent ).toBe( 'stream-HIDDEN' );
        await expect( recorder.saveTape() ).rejects.toThrow( 'without a filePath' );
        await expect( recorder.loadTape() ).rejects.toThrow( 'without a filePath' );
    } );

    it( 'reports clear errors for drift, kind mismatch, exhausted tape, invalid file, and missing payload', async () =>
    {
        // Arrange
        const badPath = join( tempDir, 'bad-tape.json' );

        await writeFile( badPath, JSON.stringify( { not : 'an array' } ), 'utf8' );

        const badReplayer = createRecordedModel( { mode : 'replay', filePath : badPath } );

        await expect( badReplayer.loadTape() ).rejects.toThrow( 'must be a JSON array' );

        const tape: RecordedEntry[] =
            [
                {
                    index    : 0,
                    kind     : 'generate',
                    request  : makeRequest( 'expected prompt' ),
                    response : makeResponse( { content : 'ok' } )
                },
                {
                    index   : 1,
                    kind    : 'generate',
                    request : makeRequest( 'no response' )
                },
                {
                    index   : 2,
                    kind    : 'stream',
                    request : makeRequest( 'no chunks' )
                }
            ];
        const replayer = createRecordedModel( { mode : 'replay', tape } );

        // Kind mismatch
        await expect( collectStream( replayer.stream( makeRequest( 'expected prompt' ) ) ) )
            .rejects.toThrow( "expected kind 'generate', got 'stream'" );

        // Prompt drift (nested string diff)
        await expect( replayer.generate( makeRequest( 'different prompt' ) ) )
            .rejects.toThrow( '$.messages[0].content' );

        // Array length drift
        await expect( replayer.generate( { messages : [ { role : 'user', content : 'a' }, { role : 'user', content : 'b' } ] } ) )
            .rejects.toThrow( '$.messages.length' );

        // Type mismatch drift
        await expect( replayer.generate( { messages : [ { role : 'user', content : 'expected prompt' } ], maxTokens : 50 } ) )
            .rejects.toThrow( '$.maxTokens' );

        // Consume entry 0 properly
        expect( ( await replayer.generate( makeRequest( 'expected prompt' ) ) ).content ).toBe( 'ok' );

        // Missing response
        await expect( replayer.generate( makeRequest( 'no response' ) ) )
            .rejects.toThrow( 'no recorded response' );

        // Missing chunks
        await expect( collectStream( replayer.stream( makeRequest( 'no chunks' ) ) ) )
            .rejects.toThrow( 'no recorded chunks' );

        // Exhausted
        await expect( replayer.generate( makeRequest( 'extra' ) ) )
            .rejects.toThrow( 'tape exhausted' );
    } );

    it( 'handles non-plain object diff fallback cleanly', async () =>
    {
        // Arrange
        const tape: RecordedEntry[] =
            [
                {
                    index    : 0,
                    kind     : 'generate',
                    request  : { messages : [ { role : 'user', content : 'hi' } ], maxTokens : 10 },
                    response : makeResponse()
                }
            ];
        const replayer = createRecordedModel( { mode : 'replay', tape } );

        // Act & Assert
        await expect( replayer.generate( { messages : [ { role : 'user', content : 'hi' } ], maxTokens : 20 } ) )
            .rejects.toThrow( '$.maxTokens: expected 10, got 20' );
    } );
} );

describe( 'Eval scorers and runEval', () =>
{
    beforeEach( () =>
    {
        vi.clearAllMocks();
    } );

    it( 'evaluates exactMatchScorer branches', async () =>
    {
        const strict = exactMatchScorer();
        const loose = exactMatchScorer( { caseSensitive : false, trim : true } );
        const untrimmed = exactMatchScorer( { trim : false } );

        expect( await strict.score( { input : 'q', output : ' Hello ', expected : 'Hello' } ) ).toEqual( {
            name   : 'exact_match',
            score  : 1,
            passed : true
        } );
        expect( ( await strict.score( { input : 'q', output : 'hello', expected : 'Hello' } ) ).passed ).toBe( false );
        expect( await strict.score( { input : 'q', output : 'hello' } ) ).toEqual( {
            name   : 'exact_match',
            score  : 0,
            passed : false,
            reason : 'No expected value provided'
        } );
        expect( ( await loose.score( { input : 'q', output : ' hello ', expected : 'HELLO' } ) ).passed ).toBe( true );
        expect( ( await untrimmed.score( { input : 'q', output : ' Hello', expected : 'Hello' } ) ).passed ).toBe( false );
    } );

    it( 'evaluates containsScorer branches', async () =>
    {
        const strict = containsScorer();
        const insensitive = containsScorer( { caseSensitive : false } );

        expect( ( await strict.score( { input : 'q', output : 'Paris is nice', expected : 'Paris' } ) ).passed ).toBe( true );
        expect( await strict.score( { input : 'q', output : 'Paris is nice', expected : 'paris' } ) ).toMatchObject( {
            name   : 'contains',
            score  : 0,
            passed : false
        } );
        expect( ( await strict.score( { input : 'q', output : 'Paris' } ) ).reason ).toBe( 'No expected value provided' );
        expect( ( await insensitive.score( { input : 'q', output : 'Paris is nice', expected : 'paris' } ) ).passed ).toBe( true );
    } );

    it( 'evaluates schemaScorer for objects, JSON strings, invalid JSON, and string schemas', async () =>
    {
        const objScorer = schemaScorer( {
            type       : 'object',
            properties : { answer : { type : 'number' } },
            required   : [ 'answer' ]
        } );
        const strScorer = schemaScorer<string>( { type : 'string', minLength : 2 } );

        expect( await objScorer.score( { input : 'q', output : { answer : 42 } } ) ).toEqual( {
            name   : 'schema',
            score  : 1,
            passed : true
        } );
        expect( ( await objScorer.score( { input : 'q', output : '{"answer":42}' } ) ).passed ).toBe( true );
        expect( ( await objScorer.score( { input : 'q', output : '{bad json' } ) ).reason ).toContain( 'Invalid JSON output' );
        expect( ( await objScorer.score( { input : 'q', output : { answer : 'nope' } } ) ).reason ).toContain( 'Schema validation failed' );
        expect( ( await strScorer.score( { input : 'q', output : 'ok' } ) ).passed ).toBe( true );
    } );

    it( 'evaluates decisionScorer with yesNo probability threshold', async () =>
    {
        // Arrange
        const decideMock = vi.fn( async ( req: DecisionRequest<any> ): Promise<DecisionResponse<any>> =>
        {
            const input = req.input as { output : string };
            const probability = input.output === 'great' ? 0.9 : 0.2;

            return {
                answers    : { rubric : { type : 'yesNo', value : probability, probability } },
                calibrated : true,
                model      : 'judge-1',
                raw        : {}
            };
        } );
        const judge: DecisionModel = { provider : 'judge', model : 'judge-1', decide : decideMock };
        const defaultScorer = decisionScorer( judge, { question : 'Is the answer helpful?' } );
        const customScorer = decisionScorer( judge, { name : 'helpfulness', question : 'Helpful?', threshold : 0.8 } );

        // Act
        const passRes = await customScorer.score( { input : 'q', output : 'great', expected : 'good' } );
        const failRes = await defaultScorer.score( { input : 'q', output : 'poor' } );

        // Assert
        expect( passRes ).toEqual( { name : 'helpfulness', score : 0.9, passed : true } );
        expect( failRes ).toMatchObject( { name : 'decision', score : 0.2, passed : false } );
        expect( failRes.reason ).toContain( 'below threshold 0.5' );
    } );

    it( 'runs eval against custom fn with concurrency, preserves order, and isolates errors', async () =>
    {
        // Arrange
        const delays = new Map<string, number>( [ [ 'a', 30 ], [ 'b', 5 ], [ 'c', 1 ] ] );
        const report = await runEval( {
            concurrency : 3,
            cases :
                [
                    { id : 'a', input : 'a', expected : 'A', metadata : { tag : 'slow' } },
                    { id : 'b', input : 'b', expected : 'B' },
                    { id : 'c', input : 'c', expected : 'C' },
                    { id : 'd', input : 'd', expected : 'D' }
                ],
            target : async ( input, ctx ) =>
            {
                if( ctx.caseId === 'c' ){throw new Error( 'case exploded' );}
                if( ctx.caseId === 'd' ){throw 'string boom';}

                await new Promise( ( resolve ) => {setTimeout( resolve, delays.get( input ) ?? 0 );} );

                return input.toUpperCase();
            },
            scorers : [ exactMatchScorer() ]
        } );

        // Assert
        expect( report.results.map( ( r ) => {return r.id;} ) ).toEqual( [ 'a', 'b', 'c', 'd' ] );
        expect( report.totalCases ).toBe( 4 );
        expect( report.passedCases ).toBe( 2 );
        expect( report.failedCases ).toBe( 2 );
        expect( report.passRate ).toBe( 0.5 );
        expect( report.meanScore ).toBe( 0.5 );
        expect( report.results[ 2 ]?.error ).toBe( 'case exploded' );
        expect( report.results[ 3 ]?.error ).toBe( 'string boom' );
        expect( report.passed ).toBe( true );
    } );

    it( 'supports LanguageModel and Agent targets (text, structured, messages, and object inputs)', async () =>
    {
        // Arrange
        const model: LanguageModel = createMockModel( {
            capabilities : { structuredOutput : true },
            responses :
                [
                    makeResponse( { content : 'Paris' } ),
                    makeResponse( { content : '{"ok":true}', structured : { ok : true } } ),
                    makeResponse( { content : 'agent answer' } )
                ]
        } );
        const agent = new Agent( { model } );

        // Act
        const lmText = await runEval( {
            cases   : [ { id : '1', input : 'Capital of France?', expected : 'Paris' } ],
            target  : model,
            scorers : [ exactMatchScorer() ]
        } );
        const lmStructured = await runEval<unknown, { ok : boolean }, unknown>( {
            cases   : [ { id : '2', input : { ping : true } } ],
            target  : model,
            scorers : [ schemaScorer( { type : 'object', properties : { ok : { type : 'boolean' } }, required : [ 'ok' ] } ) ]
        } );
        const agentReport = await runEval<any, string, string>( {
            cases   : [ { id : '3', input : [ { role : 'user', content : 'hello' } ], expected : 'agent' } ],
            target  : agent,
            scorers : [ containsScorer() ]
        } );

        // Assert
        expect( lmText.passedCases ).toBe( 1 );
        expect( lmStructured.passedCases ).toBe( 1 );
        expect( agentReport.passedCases ).toBe( 1 );
    } );

    it( 'evaluates Agent structured output target and handles empty cases / invalid concurrency', async () =>
    {
        // Arrange
        const model = createMockModel( {
            capabilities : { structuredOutput : true },
            responses    : [ makeResponse( { content : '{"n":7}', structured : { n : 7 } } ) ]
        } );
        const agent = new Agent( {
            model,
            outputStrategy : 'inline',
            outputSchema   : { type : 'object', properties : { n : { type : 'number' } }, required : [ 'n' ] }
        } );

        // Act
        const structuredAgent = await runEval<string, { n : number }, unknown>( {
            cases   : [ { id : 's1', input : 'give 7' } ],
            target  : agent,
            scorers : [ schemaScorer( { type : 'object', properties : { n : { type : 'number' } }, required : [ 'n' ] } ) ]
        } );
        const emptyReport = await runEval( {
            cases   : [],
            target  : ( input ) => {return input;},
            scorers : []
        } );

        // Assert
        expect( structuredAgent.passedCases ).toBe( 1 );
        expect( emptyReport ).toEqual( {
            results           : [],
            totalCases        : 0,
            passedCases       : 0,
            failedCases       : 0,
            passRate          : 0,
            meanScore         : 0,
            avgLatencyMs      : 0,
            p95LatencyMs      : 0,
            totalSpendUSD     : 0,
            assertionFailures : [],
            passed            : true
        } );
        await expect( runEval( {
            cases       : [],
            target      : ( x ) => {return x;},
            scorers     : [],
            concurrency : 0
        } ) ).rejects.toBeInstanceOf( InvalidInputError );
    } );

    it( 'tracks spend via SpendTracker and evaluates all assertions', async () =>
    {
        // Arrange
        const tracker = new SpendTracker();
        const report = await runEval( {
            cases :
                [
                    { id : '1', input : 'ok', expected : 'ok' },
                    { id : '2', input : 'nope', expected : 'ok' }
                ],
            target : async ( input ) =>
            {
                tracker.record(
                    'gpt-4o',
                    { promptTokens : 1000, completionTokens : 1000, totalTokens : 2000 },
                    { provider : 'openai', inputPerMillion : 1, outputPerMillion : 1 }
                );
                await new Promise( ( resolve ) => {setTimeout( resolve, 15 );} );

                return input;
            },
            scorers : [ exactMatchScorer() ],
            tracker,
            assertions :
                {
                    minPassRate      : 0.9,
                    maxTotalSpendUSD : 0.0001,
                    maxP95LatencyMs  : 1
                }
        } );

        // Assert
        expect( report.totalSpendUSD ).toBeGreaterThan( 0.001 );
        expect( report.passed ).toBe( false );
        expect( report.assertionFailures ).toHaveLength( 3 );
        expect( report.assertionFailures[ 0 ] ).toContain( 'minPassRate' );
        expect( report.assertionFailures[ 1 ] ).toContain( 'maxTotalSpendUSD' );
        expect( report.assertionFailures[ 2 ] ).toContain( 'maxP95LatencyMs' );
    } );

    it( 'aborts suite when signal is already aborted or aborts during a case', async () =>
    {
        // Pre-aborted with Error reason
        const c1 = new AbortController();

        c1.abort( new Error( 'stop now' ) );
        await expect( runEval( {
            cases   : [ { id : '1', input : 'a' } ],
            target  : ( x ) => {return x;},
            scorers : [],
            signal  : c1.signal
        } ) ).rejects.toThrow( 'stop now' );

        // Pre-aborted with non-Error reason
        const c2 = new AbortController();

        c2.abort( 'manual-cancel' );
        await expect( runEval( {
            cases   : [ { id : '1', input : 'a' } ],
            target  : ( x ) => {return x;},
            scorers : [],
            signal  : c2.signal
        } ) ).rejects.toThrow( 'Eval aborted' );

        // Aborted mid-execution
        const c3 = new AbortController();

        await expect( runEval( {
            cases  : [ { id : '1', input : 'a' }, { id : '2', input : 'b' } ],
            target : async () =>
            {
                c3.abort( new Error( 'mid-run abort' ) );
                throw new Error( 'aborted request' );
            },
            scorers : [],
            signal  : c3.signal
        } ) ).rejects.toThrow( 'aborted request' );
    } );
} );
