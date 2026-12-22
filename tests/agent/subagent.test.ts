import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { SimpleExecutionContext } from '../../src/agent/context.js';
import type { AgentEvent } from '../../src/agent/events.js';
import { createHandoffTool, createSubagentTool } from '../../src/agent/subagent.js';
import { BudgetExceededError, BudgetRefusedError, CancelledError } from '../../src/core/error.js';
import type { LanguageModel } from '../../src/core/protocol.js';
import type { ChatMessage, ModelRequest, ModelResponse, ModelStreamChunk } from '../../src/core/types.js';
import { SpendTracker } from '../../src/spend/tracker.js';
import type { Span } from '../../src/trace/types.js';

function makeMockModel(
    generateImpl: ( req: ModelRequest ) => Promise<ModelResponse> = async () =>
    {
        return {
            role         : 'assistant',
            content      : 'subagent done',
            finishReason : 'stop',
            usage        : { promptTokens : 10, completionTokens : 5, totalTokens : 15 },
            raw          : {}
        };
    },
    streamImpl: ( req: ModelRequest ) => AsyncIterable<ModelStreamChunk> = async function* ()
    {
        yield { deltaContent : 'streamed ', finishReason : undefined };
        yield { deltaContent : 'result', finishReason : 'stop', usage : { promptTokens : 10, completionTokens : 5, totalTokens : 15 } };
    }
): LanguageModel
{
    return {
        provider : 'openai',
        model    : 'gpt-4o',
        generate : vi.fn( generateImpl ),
        stream   : vi.fn( streamImpl )
    };
}

describe( 'subagent and handoff tools', () =>
{
    beforeEach( () =>
    {
        vi.clearAllMocks();
    } );

    describe( 'agent.asTool / createSubagentTool', () =>
    {
        it( 'runs child agent with isolated threadId, child span, and default result shape', async () =>
        {
            // Arrange
            const seenRequests: ChatMessage[][] = [];
            const childModel = makeMockModel( async ( req ) =>
            {
                seenRequests.push( [ ...req.messages ] );

                return {
                    role         : 'assistant',
                    content      : 'research complete',
                    finishReason : 'stop',
                    usage        : { promptTokens : 10, completionTokens : 5, totalTokens : 15 },
                    raw          : {}
                };
            } );
            const child = new Agent( { model : childModel } );
            const tool = child.asTool(
                {
                    name        : 'researcher',
                    description : 'Runs focused research'
                } );
            const startedSpans: Span[] = [];
            const parentCtx = new SimpleExecutionContext(
                {
                    threadId    : 'parent-thread-1',
                    agentId     : 'parent-agent',
                    onSpanStart : ( span ) => {startedSpans.push( span );}
                } );

            // Act
            const result = await tool.run(
                { task : 'Summarize AI trends', context : 'Focus on 2026' },
                parentCtx
            );

            // Assert
            expect( result ).toEqual(
                {
                    text     : 'research complete',
                    output   : undefined,
                    steps    : 1,
                    spendUSD : 0,
                    status   : 'completed'
                } );
            expect( seenRequests[ 0 ] ).toEqual(
                [
                    { role : 'user', content : 'Summarize AI trends\n\nContext:\nFocus on 2026' }
                ] );
            expect( startedSpans[ 0 ]!.name ).toBe( 'subagent:researcher' );
            expect( startedSpans[ 0 ]!.kind ).toBe( 'agent' );
            expect( startedSpans[ 0 ]!.attributes[ 'subagent.name' ] ).toBe( 'researcher' );
            expect( String( startedSpans[ 0 ]!.attributes[ 'subagent.threadId' ] ) ).toMatch( /^parent-thread-1:sub:researcher:/ );
            expect( startedSpans[ 1 ]!.name ).toBe( 'agent:run' );
            expect( startedSpans[ 1 ]!.attributes[ 'agent.id' ] ).toBe( 'researcher' );
        } );

        it( 'runs standalone without ExecutionContext and supports custom input/result mappers', async () =>
        {
            // Arrange
            const seen: ChatMessage[][] = [];
            const childModel = makeMockModel( async ( req ) =>
            {
                seen.push( [ ...req.messages ] );

                return {
                    role         : 'assistant',
                    content      : 'subagent done',
                    finishReason : 'stop',
                    raw          : {}
                };
            } );
            const child = new Agent( { model : childModel } );
            const tool = createSubagentTool( child,
                {
                    name         : 'worker',
                    description  : 'Custom mapped worker',
                    parameters   : {},
                    inputMapper  : ( args ) => {return `Mapped: ${String( args.payload )}`;},
                    resultMapper : ( res ) => {return { summary : res.text.toUpperCase(), steps : res.steps };}
                } );

            // Act
            const result = await tool.run( { payload : 42 } );

            // Assert
            expect( result ).toEqual( { summary : 'SUBAGENT DONE', steps : 1 } );
            expect( seen[ 0 ] ).toEqual( [ { role : 'user', content : 'Mapped: 42' } ] );
        } );

        it( 'handles non-string task arguments in default input mapper', async () =>
        {
            // Arrange
            const seen: ChatMessage[][] = [];
            const childModel = makeMockModel( async ( req ) =>
            {
                seen.push( [ ...req.messages ] );

                return {
                    role         : 'assistant',
                    content      : 'subagent done',
                    finishReason : 'stop',
                    raw          : {}
                };
            } );
            const child = new Agent( { model : childModel } );
            const tool = createSubagentTool( child,
                {
                    name        : 'json_worker',
                    description : 'Handles object input',
                    parameters  : {}
                } );

            // Act
            await tool.run( { foo : 'bar' } );

            // Assert
            expect( seen[ 0 ] ).toEqual( [ { role : 'user', content : '{"foo":"bar"}' } ] );
        } );

        it( 'propagates AbortSignal to child agent', async () =>
        {
            // Arrange
            const controller = new AbortController();
            controller.abort( new Error( 'stop now' ) );
            const childModel = makeMockModel();
            const child = new Agent( { model : childModel } );
            const tool = child.asTool( { name : 'abortable', description : 'Respects signal' } );

            // Act & Assert
            await expect( tool.run( { task : 'run' }, undefined, { signal : controller.signal } ) )
                .rejects
                .toBeInstanceOf( CancelledError );
            expect( childModel.generate ).not.toHaveBeenCalled();
        } );

        it( 'enforces maxBudgetUSD against child spendUSD', async () =>
        {
            // Arrange
            const expensiveTracker = new SpendTracker();
            const childModel = makeMockModel( async () =>
            {
                return {
                    role         : 'assistant',
                    content      : 'expensive answer',
                    finishReason : 'stop',
                    usage        : { promptTokens : 10_000, completionTokens : 5_000, totalTokens : 15_000 },
                    raw          : {}
                };
            } );
            const child = new Agent( { model : childModel, spendTracker : expensiveTracker } );
            const tightTool = child.asTool( { name : 'tight', description : 'Tight budget', maxBudgetUSD : 0.0001 } );
            const generousTool = child.asTool( { name : 'generous', description : 'Generous budget', maxBudgetUSD : 100 } );

            // Act & Assert
            await expect( tightTool.run( { task : 'costly task' } ) ).rejects.toBeInstanceOf( BudgetExceededError );
            await expect( generousTool.run( { task : 'costly task' } ) ).resolves.toMatchObject( { text : 'expensive answer', status : 'completed' } );
        } );

        it( 'refuses step 2 pre-flight when maxBudgetUSD is exhausted on step 1', async () =>
        {
            // Arrange
            const makeToolStepModel = (): LanguageModel =>
            {
                return makeMockModel( async () =>
                {
                    return {
                        role         : 'assistant',
                        content      : '',
                        finishReason : 'tool_calls',
                        toolCalls    : [ { id : 'tc_1', name : 'noop', arguments : {} } ],
                        usage        : { promptTokens : 10_000, completionTokens : 5_000, totalTokens : 15_000 },
                        raw          : {}
                    };
                } );
            };

            const noopTool = createSubagentTool(
                new Agent( { model : makeMockModel() } ),
                { name : 'noop', description : 'noop' }
            );

            // Without child spendTracker
            const untrackedModel = makeToolStepModel();
            const untrackedChild = new Agent( { model : untrackedModel, tools : [ noopTool ], maxIterations : 3 } );
            const untrackedTool = untrackedChild.asTool( { name : 'untracked_budgeted', description : 'Budgeted', maxBudgetUSD : 0.001 } );

            await expect( untrackedTool.run( { task : 'loop' } ) ).rejects.toBeInstanceOf( BudgetRefusedError );
            expect( untrackedModel.generate ).toHaveBeenCalledTimes( 1 );

            // With child spendTracker + parent context tracker
            const parentTracker = new SpendTracker();
            const parentCtx = new SimpleExecutionContext( { threadId : 'p1', tracker : parentTracker } );
            const trackedModel = makeToolStepModel();
            const trackedChild = new Agent( {
                model         : trackedModel,
                tools         : [ noopTool ],
                maxIterations : 3,
                spendTracker  : new SpendTracker()
            } );
            const trackedTool = trackedChild.asTool( { name : 'tracked_budgeted', description : 'Budgeted', maxBudgetUSD : 0.001 } );

            await expect( trackedTool.run( { task : 'loop' }, parentCtx ) ).rejects.toBeInstanceOf( BudgetRefusedError );
            expect( trackedModel.generate ).toHaveBeenCalledTimes( 1 );
        } );

        it( 'forwards streamed events when forwardEvents is provided', async () =>
        {
            // Arrange
            const childModel = makeMockModel();
            const child = new Agent( { model : childModel } );
            const events: AgentEvent[] = [];
            const tool = child.asTool(
                {
                    name          : 'streamer',
                    description   : 'Streams events',
                    forwardEvents : ( event ) => {events.push( event );}
                } );

            // Act
            const result = await tool.run( { task : 'stream this' } );

            // Assert
            expect( result ).toMatchObject( { text : 'streamed result', status : 'completed', steps : 1 } );
            expect( events.some( ( e ) => {return e.type === 'text:delta';} ) ).toBe( true );
            expect( events[ events.length - 1 ]!.type ).toBe( 'finish' );
        } );

        it( 'throws if forwardEvents stream ends without a finish event', async () =>
        {
            // Arrange
            const child = new Agent( { model : makeMockModel() } );

            vi.spyOn( child, 'runStream' ).mockImplementation( async function* ()
            {
                yield { type : 'step:start', step : 0 };
            } );
            const tool = child.asTool(
                {
                    name          : 'broken_stream',
                    description   : 'Missing finish',
                    forwardEvents : vi.fn()
                } );

            // Act & Assert
            await expect( tool.run( { task : 'run' } ) ).rejects.toThrow( /without a finish event/ );
        } );

        it( 'allows a parent Agent to invoke a child agent as a tool', async () =>
        {
            // Arrange
            const child = new Agent(
                {
                    model : makeMockModel( async () =>
                    {
                        return {
                            role         : 'assistant',
                            content      : '42',
                            finishReason : 'stop',
                            raw          : {}
                        };
                    } )
                } );
            let parentCall = 0;
            const parentModel = makeMockModel( async () =>
            {
                parentCall++;

                if( parentCall === 1 )
                {
                    return {
                        role         : 'assistant',
                        content      : 'Delegating...',
                        finishReason : 'tool_calls',
                        toolCalls    : [ { id : 'sub_1', name : 'solver', arguments : { task : 'compute answer' } } ],
                        raw          : {}
                    };
                }

                return {
                    role         : 'assistant',
                    content      : 'Child answered 42.',
                    finishReason : 'stop',
                    raw          : {}
                };
            } );
            const parent = new Agent(
                {
                    model : parentModel,
                    tools : [ child.asTool( { name : 'solver', description : 'Solves tasks' } ) ]
                } );

            // Act
            const result = await parent.run( 'What is the answer?' );

            // Assert
            expect( result.text ).toBe( 'Child answered 42.' );
            expect( result.steps ).toBe( 2 );
            expect( result.messages[ 2 ]!.content ).toContain( '"text":"42"' );
        } );
    } );

    describe( 'createHandoffTool', () =>
    {
        it( 'passes filtered conversation history and caps message count', async () =>
        {
            // Arrange
            const seen: ChatMessage[][] = [];
            const targetModel = makeMockModel( async ( req ) =>
            {
                seen.push( [ ...req.messages ] );

                return {
                    role         : 'assistant',
                    content      : 'subagent done',
                    finishReason : 'stop',
                    raw          : {}
                };
            } );
            const target = new Agent( { model : targetModel } );
            const handoff = createHandoffTool( target,
                {
                    name               : 'escalate',
                    description        : 'Escalate to specialist',
                    passHistory        : true,
                    maxHistoryMessages : 2
                } );
            const history: ChatMessage[] =
                [
                    { role : 'system', content : 'initial policy' },
                    { role : 'user', content : 'turn 1' },
                    { role : 'tool', toolCallId : 't1', name : 'lookup', content : 'skip tool role' },
                    { role : 'assistant', content : 'turn 2' }
                ];

            // Act
            await handoff.run( { task : 'Handle escalation', history } );

            // Assert
            expect( seen[ 0 ] ).toEqual(
                [
                    { role : 'user', content : 'turn 1' },
                    { role : 'assistant', content : 'turn 2' },
                    { role : 'user', content : 'Handle escalation' }
                ] );
        } );

        it( 'passes only task string when passHistory is false, empty, or capped to 0', async () =>
        {
            // Arrange
            const seen: ChatMessage[][] = [];
            const targetModel = makeMockModel( async ( req ) =>
            {
                seen.push( [ ...req.messages ] );

                return {
                    role         : 'assistant',
                    content      : 'subagent done',
                    finishReason : 'stop',
                    raw          : {}
                };
            } );
            const target = new Agent( { model : targetModel } );
            const noHistory = createHandoffTool( target,
                {
                    name        : 'no_history',
                    description : 'Drops history',
                    passHistory : false
                } );
            const zeroCap = createHandoffTool( target,
                {
                    name               : 'zero_cap',
                    description        : 'Caps history to 0',
                    maxHistoryMessages : 0
                } );
            const defaultHandoff = createHandoffTool( target,
                {
                    name        : 'default_handoff',
                    description : 'Default handoff'
                } );
            const history = [ { role : 'user', content : 'old' } ];

            // Act
            await noHistory.run( { task : 'task A', history } );
            await zeroCap.run( { task : 'task B', history } );
            await defaultHandoff.run( { task : 'task C' } );

            // Assert
            expect( seen[ 0 ] ).toEqual( [ { role : 'user', content : 'task A' } ] );
            expect( seen[ 1 ] ).toEqual( [ { role : 'user', content : 'task B' } ] );
            expect( seen[ 2 ] ).toEqual( [ { role : 'user', content : 'task C' } ] );
        } );

        it( 'keeps all eligible history when maxHistoryMessages is omitted', async () =>
        {
            // Arrange
            const seen: ChatMessage[][] = [];
            const targetModel = makeMockModel( async ( req ) =>
            {
                seen.push( [ ...req.messages ] );

                return {
                    role         : 'assistant',
                    content      : 'subagent done',
                    finishReason : 'stop',
                    raw          : {}
                };
            } );
            const target = new Agent( { model : targetModel } );
            const handoff = createHandoffTool( target,
                {
                    name        : 'full_handoff',
                    description : 'Full eligible history'
                } );

            // Act
            await handoff.run(
                {
                    task : 'continue',
                    history :
                        [
                            { role : 'system', content : 'policy' },
                            { role : 'user', content : 'question' },
                            { role : 'tool', content : 'ignored' }
                        ]
                } );

            // Assert
            expect( seen[ 0 ] ).toEqual(
                [
                    { role : 'system', content : 'policy' },
                    { role : 'user', content : 'question' },
                    { role : 'user', content : 'continue' }
                ] );
        } );
    } );
} );
