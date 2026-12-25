import type { LanguageModel } from '../core/protocol.js';
import type { DecisionModel } from '../core/decision.js';
import type { ChatMessage } from '../core/types.js';
import type { Agent, AgentResult } from '../agent/agent.js';
import type { CheckpointManager } from '../agent/checkpoint.js';
import type { Tool } from '../agent/tool.js';
import type { SpendTracker } from '../spend/tracker.js';

export type VerifierOutcome =
    {
        pass     : boolean
        summary? : string
        issues?  : string[]
        score?   : number
    }

export type VerifierCheckResult = VerifierOutcome &
{
    name : string
}

export type Verifier =
    {
        name  : string
        check : ( result: AgentResult, attempt: number ) => Promise<VerifierOutcome> | VerifierOutcome
    }

export type VerifyAttemptRecord =
    {
        attempt : number
        result  : AgentResult
        checks  : VerifierCheckResult[]
        passed  : boolean
    }

export type VerifyLoopOptions =
    {
        agent           : Agent
        input           : string | ChatMessage[]
        verifiers       : Verifier[]
        maxAttempts?    : number
        threadId?       : string
        agentId?        : string
        maxBudgetUSD?   : number
        spendTracker?   : SpendTracker
        formatFeedback? : ( failed: VerifierCheckResult[], attempt: number ) => string
        signal?         : AbortSignal
        onAttempt?      : ( record: VerifyAttemptRecord ) => void
    }

export type VerifyLoopResult =
    {
        passed        : boolean
        attempts      : number
        result        : AgentResult
        history       : VerifyAttemptRecord[]
        totalSpendUSD : number
    }

export type BakeoffCandidate =
    {
        id           : string
        model?       : LanguageModel
        agent?       : Agent
        prompt?      : string
        temperature? : number
    }

export type BakeoffCandidateOutcome =
    {
        id         : string
        ok         : boolean
        text       : string
        spendUSD   : number
        result?    : AgentResult
        error?     : unknown
        score?     : number
        rationale? : string
    }

export type BakeoffJudge =
    | { scorer : ( candidate: BakeoffCandidateOutcome, input: string | ChatMessage[] ) => Promise<number | { score : number, rationale? : string }> | number | { score : number, rationale? : string } }
    | { decisionModel : DecisionModel, rubric : string }
    | { agent : Agent, instructions? : string };

export type BakeoffOptions =
    {
        input        : string | ChatMessage[]
        candidates   : BakeoffCandidate[]
        concurrency? : number
        judge?       : BakeoffJudge
        synthesizer? : LanguageModel | Agent
        signal?      : AbortSignal
    }

export type BakeoffResult =
    {
        winner        : BakeoffCandidateOutcome | null
        candidates    : BakeoffCandidateOutcome[]
        synthesized?  : string
        totalSpendUSD : number
    }

export type PlanExecuteOptions =
    {
        plannerModel         : LanguageModel
        executorModel        : LanguageModel
        tools?               : Tool[]
        writeToolNames?      : string[]
        plannerInstructions? : string
        executorInstructions?: string
        requirePlanApproval? : boolean
        verifiers?           : Verifier[]
        maxVerifyAttempts?   : number
        checkpointManager?   : CheckpointManager
        spendTracker?        : SpendTracker
        planBudgetUSD?       : number
        executeBudgetUSD?    : number
        maxIterations?       : number
    }

export type PlanExecuteResult =
    | {
        status        : 'awaiting_approval'
        threadId      : string
        plan          : string
        planResult    : AgentResult
        totalSpendUSD : number
    }
    | {
        status        : 'completed' | 'failed'
        threadId      : string
        plan          : string
        planResult    : AgentResult
        executeResult : AgentResult
        verifyResult? : VerifyLoopResult
        totalSpendUSD : number
    };
