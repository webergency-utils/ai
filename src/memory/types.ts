import type { EmbeddingProtocol } from '../core/embeddings.js';
import type { LanguageModel } from '../core/protocol.js';
import type { IDocumentStore } from '../storage/document.js';
import type { IVectorStore } from '../storage/vector.js';

export type MemoryKind = 'episodic' | 'semantic' | 'procedural';

export type MemoryEntry =
    {
        id          : string
        namespace   : string
        kind        : MemoryKind
        content     : string
        contentHash : string
        tags        : string[]
        importance  : number
        accessCount : number
        createdAt   : number
        updatedAt   : number
        expiresAt?  : number
        metadata?   : Record<string, unknown>
    }

export type RememberInput =
    {
        content     : string
        kind?       : MemoryKind
        tags?       : string[]
        importance? : number
        ttlMs?      : number
        metadata?   : Record<string, unknown>
    }

export type RecallOptions =
    {
        limit?          : number
        kind?           : MemoryKind
        tags?           : string[]
        minScore?       : number
        includeExpired? : boolean
    }

export type RecalledMemory =
    {
        entry      : MemoryEntry
        score      : number
        similarity : number
        recency    : number
    }

export type ListMemoriesFilter =
    {
        kind?           : MemoryKind
        tags?           : string[]
        includeExpired? : boolean
    }

export type DistillOptions =
    {
        model?     : LanguageModel
        extractor? : ( messages: readonly { role : string, content : string }[] ) => Promise<RememberInput[]> | RememberInput[]
        kind?      : MemoryKind
        tags?      : string[]
    }

export type MemoryHooksOptions =
    {
        recallLimit? : number
        minScore?    : number
        kind?        : MemoryKind
        tags?        : string[]
        header?      : string
    }

export type AgentMemoryOptions =
    {
        store?          : IDocumentStore
        vectorStore?    : IVectorStore
        embeddingModel? : EmbeddingProtocol
        namespace?      : string
        collection?     : string
        halfLifeMs?     : number
        now?            : () => number
    }
