import { AIError } from '../core/error.js';
import type { ChatMessage } from '../core/types.js';
import { Agent, type AgentResult } from '../agent/agent.js';
import { CheckpointManager } from '../agent/checkpoint.js';
import { MemoryDocStore } from '../storage/document.js';
import { SpendTracker } from '../spend/tracker.js';
import { runVerifyLoop } from './verify-loop.js';
import type { PlanExecuteOptions, PlanExecuteResult } from './types.js';

interface PendingPlan
{
    plan       : string
    planResult : AgentResult
    spendUSD   : number
}

export class PlanExecuteRunner
{
    readonly #options           : PlanExecuteOptions;
    readonly #checkpointManager : CheckpointManager;
    readonly #spendTracker?     : SpendTracker;
    readonly #pending           = new Map<string, PendingPlan>();

    constructor( options: PlanExecuteOptions )
    {
        this.#options = options;
        this.#checkpointManager = options.checkpointManager ?? new CheckpointManager( new MemoryDocStore() );
        this.#spendTracker = options.spendTracker;
    }

    public async run(
        input: string | ChatMessage[],
        options: { threadId? : string, signal? : AbortSignal } = {}
    ): Promise<PlanExecuteResult>
    {
        const threadId = options.threadId ?? `planexec_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 8 )}`;
        const planTracker = this.#makeTracker( this.#options.planBudgetUSD );
        const writeSet = new Set( this.#options.writeToolNames ?? [] );
        const plannerTools = ( this.#options.tools ?? [] ).filter( ( t ) => {return !writeSet.has( t.name );} );

        const planner = new Agent( {
            model             : this.#options.plannerModel,
            instructions      : this.#options.plannerInstructions ?? 'Produce a concise, actionable implementation plan. Do not make edits.',
            tools             : plannerTools,
            maxIterations     : this.#options.maxIterations,
            checkpointManager : this.#checkpointManager,
            spendTracker      : planTracker
        } );

        const planResult = await planner.run( input, {
            threadId,
            agentId : 'planner',
            ...( options.signal ? { signal : options.signal } : {} )
        } );

        const planSpend = planTracker ? planTracker.totalSpendUSD : planResult.spendUSD;

        if( this.#options.requirePlanApproval )
        {
            this.#pending.set( threadId, { plan : planResult.text, planResult, spendUSD : planSpend } );

            return {
                status        : 'awaiting_approval',
                threadId,
                plan          : planResult.text,
                planResult,
                totalSpendUSD : planSpend
            };
        }

        return this.#executePhase( threadId, planResult.text, planResult, planSpend, undefined, options.signal );
    }

    public async approve(
        threadId: string,
        feedback?: string,
        options: { signal? : AbortSignal } = {}
    ): Promise<PlanExecuteResult>
    {
        const pending = this.#pending.get( threadId );

        if( !pending )
        {
            throw new AIError( `No pending plan awaiting approval for thread '${threadId}'`, 'BOOST_NO_PENDING_PLAN', { threadId } );
        }

        this.#pending.delete( threadId );

        return this.#executePhase( threadId, pending.plan, pending.planResult, pending.spendUSD, feedback, options.signal );
    }

    async #executePhase(
        threadId: string,
        plan: string,
        planResult: AgentResult,
        planSpend: number,
        feedback?: string,
        signal?: AbortSignal
    ): Promise<PlanExecuteResult>
    {
        const execTracker = this.#makeTracker( this.#options.executeBudgetUSD );
        const executor = new Agent( {
            model             : this.#options.executorModel,
            instructions      : this.#options.executorInstructions ?? 'Execute the approved plan precisely.',
            tools             : this.#options.tools ?? [],
            maxIterations     : this.#options.maxIterations,
            checkpointManager : this.#checkpointManager,
            spendTracker      : execTracker
        } );

        const execPrompt = feedback
            ? `Plan approved with feedback: ${feedback}\n\nExecute the plan now.`
            : 'Execute the plan above now.';

        if( this.#options.verifiers && this.#options.verifiers.length > 0 )
        {
            const verifyResult = await runVerifyLoop( {
                agent        : executor,
                input        : execPrompt,
                verifiers    : this.#options.verifiers,
                maxAttempts  : this.#options.maxVerifyAttempts,
                threadId,
                agentId      : 'executor',
                spendTracker : execTracker,
                signal
            } );

            return {
                status        : verifyResult.passed ? 'completed' : 'failed',
                threadId,
                plan,
                planResult,
                executeResult : verifyResult.result,
                verifyResult,
                totalSpendUSD : planSpend + verifyResult.totalSpendUSD
            };
        }

        const executeResult = await executor.run( execPrompt, {
            threadId,
            agentId : 'executor',
            ...( signal ? { signal } : {} )
        } );
        const execSpend = execTracker ? execTracker.totalSpendUSD : executeResult.spendUSD;

        return {
            status        : executeResult.status === 'completed' ? 'completed' : 'failed',
            threadId,
            plan,
            planResult,
            executeResult,
            totalSpendUSD : planSpend + execSpend
        };
    }

    #makeTracker( budgetUSD?: number ): SpendTracker | undefined
    {
        if( budgetUSD !== undefined )
        {
            return this.#spendTracker
                ? this.#spendTracker.createChildTracker( {
                    maxBudgetUSD    : budgetUSD,
                    categoryBudgets : { model : budgetUSD }
                } )
                : new SpendTracker( {
                    maxBudgetUSD    : budgetUSD,
                    categoryBudgets : { model : budgetUSD }
                } );
        }

        return this.#spendTracker;
    }
}

export function createPlanExecuteRunner( options: PlanExecuteOptions ): PlanExecuteRunner
{
    return new PlanExecuteRunner( options );
}
