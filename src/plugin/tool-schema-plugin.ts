// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyNode = Record<string, any>;

interface TypeScriptModule
{
    ScriptTarget                    : Record<string, number>
    ScriptKind                      : Record<string, number>
    SyntaxKind                      : Record<string, number>
    createSourceFile                : ( fileName: string, text: string, target: number, setParentNodes?: boolean, scriptKind?: number ) => AnyNode
    getJSDocCommentsAndTags         : ( node: AnyNode ) => AnyNode[]
    isJSDoc                         : ( node: AnyNode ) => boolean
    isTypeAliasDeclaration          : ( node: AnyNode ) => boolean
    isInterfaceDeclaration          : ( node: AnyNode ) => boolean
    isParenthesizedTypeNode         : ( node: AnyNode ) => boolean
    isLiteralTypeNode               : ( node: AnyNode ) => boolean
    isStringLiteral                 : ( node: AnyNode ) => boolean
    isNoSubstitutionTemplateLiteral : ( node: AnyNode ) => boolean
    isNumericLiteral                : ( node: AnyNode ) => boolean
    isArrayTypeNode                 : ( node: AnyNode ) => boolean
    isTypeReferenceNode             : ( node: AnyNode ) => boolean
    isIdentifier                    : ( node: AnyNode ) => boolean
    isUnionTypeNode                 : ( node: AnyNode ) => boolean
    isTypeLiteralNode               : ( node: AnyNode ) => boolean
    isPropertySignature             : ( node: AnyNode ) => boolean
    isCallExpression                : ( node: AnyNode ) => boolean
    isNewExpression                 : ( node: AnyNode ) => boolean
    isObjectLiteralExpression       : ( node: AnyNode ) => boolean
    isPropertyAssignment            : ( node: AnyNode ) => boolean
    isArrowFunction                 : ( node: AnyNode ) => boolean
    isFunctionExpression            : ( node: AnyNode ) => boolean
    isMethodDeclaration             : ( node: AnyNode ) => boolean
    forEachChild                    : ( node: AnyNode, cb: ( child: AnyNode ) => void ) => void
}

export interface TransformToolSourceOptions
{
    fileName? : string
    /** Optional pre-loaded `typescript` compiler module. */
    ts?       : unknown
}

export interface TransformToolSourceResult
{
    code        : string
    transformed : boolean
}

export interface ToolSchemaPluginOptions
{
    filter? : RegExp
}

export interface ToolSchemaPlugin
{
    name      : string
    transform : ( code: string, id: string ) => Promise<{ code : string, map : null } | null>
}

interface TextEdit
{
    pos  : number
    text : string
}

const DEFAULT_FILTER = /\.(?:[cm]?ts|tsx)$/;

function readJsDocDescription( ts: TypeScriptModule, node: AnyNode ): string | undefined
{
    const tags = ts.getJSDocCommentsAndTags( node );

    for( const entry of tags )
    {
        if( ts.isJSDoc( entry ) && entry.comment )
        {
            const text = typeof entry.comment === 'string'
                ? entry.comment.trim()
                : ( entry.comment as AnyNode[] ).map( ( c ) => {return String( c.text ?? '' );} ).join( '' ).trim();

            if( text.length > 0 ){return text;}
        }
    }

    return undefined;
}

function collectTypeAliases( ts: TypeScriptModule, sf: AnyNode ): Map<string, AnyNode>
{
    const map = new Map<string, AnyNode>();

    for( const stmt of sf.statements as AnyNode[] )
    {
        if( ts.isTypeAliasDeclaration( stmt ) )
        {
            map.set( String( stmt.name.text ), stmt.type );
        }
        else if( ts.isInterfaceDeclaration( stmt ) )
        {
            map.set( String( stmt.name.text ), stmt );
        }
    }

    return map;
}

function typeNodeToJsonSchema(
    ts: TypeScriptModule,
    node: AnyNode,
    aliases: Map<string, AnyNode>,
    visited: Set<string>
): Record<string, unknown>
{
    if( ts.isParenthesizedTypeNode( node ) )
    {
        return typeNodeToJsonSchema( ts, node.type, aliases, visited );
    }

    if( node.kind === ts.SyntaxKind.StringKeyword )
    {
        return { type : 'string' };
    }

    if( node.kind === ts.SyntaxKind.NumberKeyword )
    {
        return { type : 'number' };
    }

    if( node.kind === ts.SyntaxKind.BooleanKeyword )
    {
        return { type : 'boolean' };
    }

    if( node.kind === ts.SyntaxKind.NullKeyword || ( ts.isLiteralTypeNode( node ) && node.literal.kind === ts.SyntaxKind.NullKeyword ) )
    {
        return { type : 'null' };
    }

    if( ts.isLiteralTypeNode( node ) )
    {
        if( ts.isStringLiteral( node.literal ) || ts.isNoSubstitutionTemplateLiteral( node.literal ) )
        {
            return { type : 'string', enum : [ String( node.literal.text ) ] };
        }

        if( ts.isNumericLiteral( node.literal ) )
        {
            return { type : 'number', enum : [ Number( node.literal.text ) ] };
        }
    }

    if( ts.isArrayTypeNode( node ) )
    {
        return { type : 'array', items : typeNodeToJsonSchema( ts, node.elementType, aliases, visited ) };
    }

    if( ts.isTypeReferenceNode( node ) && ts.isIdentifier( node.typeName ) )
    {
        const name = String( node.typeName.text );

        if( name === 'Array' && node.typeArguments && node.typeArguments.length === 1 )
        {
            return { type : 'array', items : typeNodeToJsonSchema( ts, node.typeArguments[ 0 ], aliases, visited ) };
        }

        if( name === 'Record' && node.typeArguments && node.typeArguments.length === 2 )
        {
            return {
                type                 : 'object',
                additionalProperties : typeNodeToJsonSchema( ts, node.typeArguments[ 1 ], aliases, visited )
            };
        }

        const resolved = aliases.get( name );

        if( resolved && !visited.has( name ) )
        {
            visited.add( name );

            try
            {
                if( ts.isInterfaceDeclaration( resolved ) )
                {
                    return membersToObjectSchema( ts, resolved.members as AnyNode[], aliases, visited );
                }

                return typeNodeToJsonSchema( ts, resolved, aliases, visited );
            }
            finally
            {
                visited.delete( name );
            }
        }
    }

    if( ts.isUnionTypeNode( node ) )
    {
        const literals: Array<string | number> = [];
        let allStrings = true;
        let allNumbers = true;

        for( const member of node.types as AnyNode[] )
        {
            if( ts.isLiteralTypeNode( member ) && ts.isStringLiteral( member.literal ) )
            {
                literals.push( String( member.literal.text ) );
                allNumbers = false;
            }
            else if( ts.isLiteralTypeNode( member ) && ts.isNumericLiteral( member.literal ) )
            {
                literals.push( Number( member.literal.text ) );
                allStrings = false;
            }
            else
            {
                allStrings = false;
                allNumbers = false;
            }
        }

        if( literals.length === node.types.length && ( allStrings || allNumbers ) )
        {
            return { type : allStrings ? 'string' : 'number', enum : literals };
        }

        return { anyOf : ( node.types as AnyNode[] ).map( ( m ) => {return typeNodeToJsonSchema( ts, m, aliases, visited );} ) };
    }

    if( ts.isTypeLiteralNode( node ) )
    {
        return membersToObjectSchema( ts, node.members as AnyNode[], aliases, visited );
    }

    return {};
}

function membersToObjectSchema(
    ts: TypeScriptModule,
    members: AnyNode[],
    aliases: Map<string, AnyNode>,
    visited: Set<string>
): Record<string, unknown>
{
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    for( const member of members )
    {
        if( !ts.isPropertySignature( member ) || !member.type || !member.name ){continue;}

        const key = ts.isIdentifier( member.name )
            ? String( member.name.text )
            : ( ts.isStringLiteral( member.name ) ? String( member.name.text ) : String( member.name.getText() ) );
        const propSchema = typeNodeToJsonSchema( ts, member.type, aliases, visited );
        const desc = readJsDocDescription( ts, member );

        if( desc !== undefined )
        {
            propSchema.description = desc;
        }

        properties[ key ] = propSchema;

        if( !member.questionToken )
        {
            required.push( key );
        }
    }

    return {
        type : 'object',
        properties,
        ...( required.length > 0 ? { required } : {} )
    };
}

function getPropertyName( ts: TypeScriptModule, prop: AnyNode ): string | undefined
{
    if( !prop.name ){return undefined;}

    if( ts.isIdentifier( prop.name ) || ts.isStringLiteral( prop.name ) )
    {
        return String( prop.name.text );
    }

    return undefined;
}

function isTargetToolCall( ts: TypeScriptModule, node: AnyNode ): boolean
{
    if( ts.isCallExpression( node ) && ts.isIdentifier( node.expression ) && node.expression.text === 'createTool' )
    {
        return true;
    }

    if( ts.isNewExpression( node ) && ts.isIdentifier( node.expression ) && node.expression.text === 'Tool' )
    {
        return true;
    }

    return false;
}

async function loadTypeScript( provided?: unknown ): Promise<TypeScriptModule>
{
    if( provided ){return provided as TypeScriptModule;}

    // Dynamic specifier prevents bundler/d.ts resolution from requiring `typescript` at consumer install time.
    const moduleName = 'typescript';
    const mod = await import( moduleName ) as TypeScriptModule & { default? : TypeScriptModule };

    return mod.default ?? mod;
}

export async function transformToolSource(
    code: string,
    options: TransformToolSourceOptions = {}
): Promise<TransformToolSourceResult>
{
    if( !code.includes( 'createTool' ) && !code.includes( 'new Tool' ) )
    {
        return { code, transformed : false };
    }

    const ts = await loadTypeScript( options.ts );
    const fileName = options.fileName ?? 'source.ts';
    const sf = ts.createSourceFile(
        fileName,
        code,
        ts.ScriptTarget.Latest,
        true,
        fileName.endsWith( '.tsx' ) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const aliases = collectTypeAliases( ts, sf );
    const edits: TextEdit[] = [];

    const visit = ( node: AnyNode ): void =>
    {
        if( isTargetToolCall( ts, node ) && node.arguments && node.arguments.length === 1 )
        {
            const arg = node.arguments[ 0 ] as AnyNode;

            if( ts.isObjectLiteralExpression( arg ) )
            {
                const hasParameters = ( arg.properties as AnyNode[] ).some( ( p ) => {return getPropertyName( ts, p ) === 'parameters';} );
                const executeProp = ( arg.properties as AnyNode[] ).find( ( p ) => {return getPropertyName( ts, p ) === 'execute';} );

                if( !hasParameters && executeProp )
                {
                    let firstParamType: AnyNode | undefined;

                    if( ts.isPropertyAssignment( executeProp ) && ( ts.isArrowFunction( executeProp.initializer ) || ts.isFunctionExpression( executeProp.initializer ) ) )
                    {
                        firstParamType = ( executeProp.initializer.parameters as AnyNode[] )[ 0 ]?.type;
                    }
                    else if( ts.isMethodDeclaration( executeProp ) )
                    {
                        firstParamType = ( executeProp.parameters as AnyNode[] )[ 0 ]?.type;
                    }

                    if( firstParamType )
                    {
                        const jsonSchema = typeNodeToJsonSchema( ts, firstParamType, aliases, new Set() );
                        const insertPos = Number( executeProp.getStart( sf ) );
                        const snippet = `parameters : ${JSON.stringify( jsonSchema )},\n    `;

                        edits.push( { pos : insertPos, text : snippet } );
                    }
                }
            }
        }

        ts.forEachChild( node, visit );
    };

    visit( sf );

    if( edits.length === 0 )
    {
        return { code, transformed : false };
    }

    edits.sort( ( a, b ) => {return b.pos - a.pos;} );

    let nextCode = code;

    for( const edit of edits )
    {
        nextCode = `${nextCode.slice( 0, edit.pos )}${edit.text}${nextCode.slice( edit.pos )}`;
    }

    return { code : nextCode, transformed : true };
}

export function createToolSchemaPlugin( options: ToolSchemaPluginOptions = {} ): ToolSchemaPlugin
{
    const filter = options.filter ?? DEFAULT_FILTER;

    return {
        name : 'webergency-ai-tool-schema',
        async transform( code: string, id: string )
        {
            if( !filter.test( id ) ){return null;}

            const result = await transformToolSource( code, { fileName : id } );

            return result.transformed ? { code : result.code, map : null } : null;
        }
    };
}
