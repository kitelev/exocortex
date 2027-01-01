// Domain exports
export * from "./domain/constants/AssetClass";
export * from "./domain/constants/EffortStatus";
export { EFFORT_STATUS_OPTIONS } from "./domain/constants/EffortStatusOptions";
export { GroundingType } from "./domain/constants/GroundingType";
export {
  GROUNDING_TYPE_UIDS,
  GROUNDING_TYPE_UID_TO_ENUM,
  GROUNDING_TYPE_IRI_TO_ENUM,
  resolveGroundingTypeFromIRI,
  resolveGroundingTypeFromWikilinkLiteral,
} from "./domain/constants/GroundingTypeUIDs";
export {
  CommandProperty,
  PreconditionProperty,
  GroundingProperty,
  CommandBindingProperty,
  CommandBindingStyleProperty,
} from "./domain/constants/CommandProperty";
export {
  type CommandVariant,
  type LabelClass,
  type StyleSource,
  COMMAND_VARIANT_VALUES,
  LABEL_CLASS_VALUES,
  STYLE_SOURCE_VALUES,
  isCommandVariant,
  isLabelClass,
  isStyleSource,
} from "./domain/constants/CommandBindingStyleEnums";
export type {
  CommandDefinition,
  PreconditionDefinition,
  GroundingDefinition,
  CommandBindingDefinition,
  PropertyDefaultResolved,
  InheritanceRuleResolved,
  // req 656bd2d9 — the projected inputSchema field shape, exported so the
  // plugin form layer and any pre-flight caller share ONE declaration instead
  // of each restating it (review LOW-2).
  InputSchemaField,
} from "./domain/models/CommandDefinition";
export {
  isCommandFrontmatter,
  isPreconditionFrontmatter,
  isGroundingFrontmatter,
  isCommandBindingFrontmatter,
} from "./domain/models/CommandDefinition";
export { parseGroundingDefinitionFromFrontmatter } from "./domain/models/GroundingFrontmatterParser";
export * from "./domain/models/GraphNode";
export * from "./domain/models/GraphData";
export * from "./domain/models/GraphEdge";
export * from "./domain/models/GraphTypes";
export * from "./domain/models/AreaNode";
export * from "./domain/models/rdf";
export * from "./domain/models/exo003";
export * from "./domain/commands/visibility";
export {
  TS_FLOOR_AS_UID_EXO,
  TS_FLOOR_AS_UID_EXOCMD,
  TS_FLOOR_AS_UID_SHARED_IDENTITIES,
  SDK_FLOOR_ASSETSPACE_UIDS,
  PLUGIN_UI_FLOOR_ASSETSPACE_UIDS,
  SDK_FLOOR,
  PLUGIN_UI_FLOOR,
  CATALOG_KEEP_NAMESPACES,
  TsFloorViolationError,
  assertTsFloor,
  assertTsFloorReconciled,
  isTsFloorAssetSpace,
  isTsFloorMountPath,
} from "./domain/profile/TsFloorGuard";
export type { FloorIdentity } from "./domain/profile/TsFloorGuard";
export { transitiveDependsOnClosure } from "./domain/profile/AssetSpaceDependsOn";
export {
  DEPENDENCY_KIND_TBOX_UID,
  DEPENDENCY_KIND_REFERENCE_UID,
  PARKED_ROOT,
  classifyMountTransition,
  parkedPathFor,
  resolveDependencyKind,
} from "./domain/profile/ParkedMountState";
export type {
  DependencyKind,
  MountState,
  MountTransition,
  MountTransitionInput,
} from "./domain/profile/ParkedMountState";
export { ParkedAssetIndex } from "./domain/profile/ParkedAssetIndex";
export type {
  ParkedAssetHit,
  ParkedVaultReader,
} from "./domain/profile/ParkedAssetIndex";
export type { IPropertyValidationService, ValidationResult } from "./domain/services/IPropertyValidationService";

// Property definition types
export {
  PropertyFieldType,
  rangeToFieldType,
} from "./domain/types/PropertyFieldType";
export {
  type PropertyDefinition,
  type PropertyOption,
  propertyNameToUri,
  uriToPropertyName,
  extractPropertyLabel,
} from "./domain/types/PropertyDefinition";

// Services exports
export { CommandResolver, type ResolvedCommand } from "./services/CommandResolver";
export {
  PreconditionEvaluator,
  type EvalContext,
  type HostFunction,
} from "./services/PreconditionEvaluator";
export {
  hasNonUidFilename,
  hasUidFilename,
  registerDefaultHostFunctions,
} from "./services/preconditionHostFunctions";
// req e11cfb66 (RFC 40ada8af slice 1) — an asset's command-button set and its
// grouping by category, computed in core for every surface (CLI resolve-buttons,
// card); the plugin keeps its own copy, held identical by a parity test.
export {
  resolveCommandButtonSet,
  cleanRef,
  extractClasses,
  deriveStoreSymbolicClasses,
  type CommandButton,
  type CommandButtonSet,
  type CommandButtonVaultPort,
  type ResolveCommandButtonSetInput,
} from "./services/commandButtonSet";
export {
  groupCommandButtons,
  buttonGroupKey,
  buttonGroupTitle,
  DEFAULT_BUTTON_GROUP_ORDER,
  OTHER_BUTTON_GROUP,
  type CommandButtonGroup,
} from "./domain/commands/buttonGroups";
// req ee3720e1 (RFC 40ada8af slice 1) — display labels of an asset's
// frontmatter keys (short name + disambiguation by class), the plugin
// Properties-block rule, computed in core.
export {
  PropertyDefinitionIndex,
  computePropertyDisplayLabels,
  disambiguatePropertyLabels,
  labelLocalPart,
  labelClassSegment,
  classNameFromLabel,
  EXO_PROPERTY_CLASS_UID,
  type PropertyLabelKey,
  type PropertyDefinitionInfo,
  type PropertyDefinitionLookup,
} from "./domain/properties/propertyDisplayLabels";
export {
  GroundingExecutor,
  ServiceRegistry,
  // Issue #4298 — the executor's missing-input verdict, reachable by a
  // pre-flight (CLI `apply --dry-run`) so the preview and the real run agree
  // by construction rather than by a maintained copy.
  //
  // `missingInputHint` is deliberately NOT re-exported: only `findMissingInput`
  // (the walker) and `missingInputError` (the shared wording) are needed across
  // the package boundary, and the hint helper is reachable from tests by its
  // source path. Keeping it internal keeps the semver surface at what callers
  // actually use (PR #4299 review, LOW-1).
  missingInputError,
  findMissingInput,
  // ems__Bug 3abb3977 — the same verdict already WORDED for the grounding type
  // that is missing its input (`property_set` / `property_append` /
  // `property_replace`), so the CLI pre-flight prints exactly what the
  // executing path would have returned.
  findMissingInputError,
  // req 656bd2d9 — the SECOND, independent pre-flight: the command's own
  // declared `exocmd__Grounding_inputSchema` contract. Separate from the
  // value-template check above (different source, different gate), and shared
  // verbatim by `apply`'s dry-run and executing paths so both verdicts agree.
  findInputSchemaViolation,
  missingRequiredInputError,
  type ExecutionResult,
  type UserInput,
  type IGroundingService,
  type ClassLabelToUidResolver,
  type RefToFolderResolver,
  type RefToFrontmatterResolver,
} from "./services/GroundingExecutor";
export { createVaultFrontmatterClassLabelResolver } from "./services/VaultFrontmatterClassLabelResolver";
export { createVaultFrontmatterRefToFolderResolver } from "./services/VaultFrontmatterRefToFolderResolver";
export { createVaultFrontmatterRefToFrontmatterResolver } from "./services/VaultFrontmatterRefToFrontmatterResolver";
// req f5b79260 (ticket 316dd2be, onto-RFC 4a8d887a) — the creation gate: a
// vault-declared exocmd__CreationGate rule judged at every new-file write point.
export * from "./services/creationGate";
export {
  NamedQueryRunner,
  type NamedQueryRunnerPort,
  type NamedQueryContext,
  type NamedQueryParam,
  type NamedQueryScalar,
  type NamedQueryRunOptions,
  UnsetQueryTokenError,
} from "./services/NamedQueryRunner";
export { findUnsetQueryTokens } from "./services/findUnsetQueryTokens";
export type { ExoQLEvalResult } from "./exoql/evaluateWithExoEval";
export { iriToObsidianName } from "./utilities/iriToObsidianName";
export { labelTermBearers } from "./utilities/assetLabelLookup";
export { extractSparqlBlock, stripFrontmatter } from "./utilities/sparqlBlock";
export {
  CommandExecutionFlow,
  type CommandExecutionContext,
  type CommandPromptAdapter,
  type IFileOpener,
} from "./services/CommandExecutionFlow";
export {
  createTripleStoreRequiredPropertyResolver,
  type RequiredPropertyResolver,
  type RequiredPropertyField,
  type RequiredPropertyFieldType,
  // req 07509cf9 — the sibling anchored on `exo__Property_domain`: the
  // properties a class DECLARES, not just the ones it REQUIRES.
  createTripleStoreClassPropertyResolver,
  type ClassPropertyResolver,
  type ClassPropertyField,
} from "./services/RequiredPropertyResolver";
// Ticket 534a7a46 — declared `exo__Property_range` by the definition's
// `prefix__Name` label, read from a triple store. The port `GroundingExecutor`
// takes so its create_instance / property_set writes type a scalar by the
// declaration, as `cli create` / `cli set-property` do (CLI↔UI parity #3417).
// Exported next to its sibling above because it is the same kind of thing: a
// store-backed resolver factory plus its port type.
export {
  createTripleStoreDeclaredRanges,
  type DeclaredRangesResolver,
} from "./services/DeclaredRangesResolver";
export { TaskStatusService } from "./services/TaskStatusService";
export {
  AreaHierarchyBuilder,
  type AssetRelation,
} from "./services/AreaHierarchyBuilder";
export { ClassCreationService } from "./services/ClassCreationService";
export { EffortStatusWorkflow } from "./services/EffortStatusWorkflow";
export { WorkflowEngine } from "./services/WorkflowEngine";
export type { WorkflowValidationResult } from "./services/WorkflowEngine";
export { WorkflowResolver } from "./services/WorkflowResolver";
// Homoiconic substitution-token registry (RFC 727572d2). Public so consumers
// (Obsidian plugin templating, CLI) can resolve/register token vocabulary —
// e.g. the editor "Insert template token" command reuses `getResolver`.
export {
  installDefaultResolvers,
  getResolver,
  registerResolver,
  clearResolvers,
  getRegisteredResolverIds,
} from "./services/SubstitutionResolverRegistry";
export type {
  ResolverContext,
  ResolverFn,
} from "./services/SubstitutionResolverRegistry";
// Homoiconic templating (vehy 2-4) — resolve `$token` markers inside a markdown
// body via the shared registry. Consumed by the editor "Insert template"
// command and the `body_template` grounding step.
export { resolveTemplateBody, stripTemplateFrontmatter } from "./services/TemplateBodyResolver";
export { InstantiationRuleResolver } from "./services/InstantiationRuleResolver";
export type { InstantiationRule, PropertySetRule } from "./services/InstantiationRuleResolver";
export { VisibilityGenerator } from "./services/VisibilityGenerator";
export type { VisibleCommand } from "./services/VisibilityGenerator";
export { WorkflowCommandAdapter } from "./services/WorkflowCommandAdapter";
export type {
  WorkflowDefinition,
  WorkflowStateDefinition,
  WorkflowTransitionDefinition,
} from "./domain/models/WorkflowDefinition";
export { FolderRepairService } from "./services/FolderRepairService";
export { extractAssetReference } from "./utilities/extractAssetReference";
export { LoggingService } from "./services/LoggingService";
export { PropertyCleanupService } from "./services/PropertyCleanupService";
export { RenameToUidService } from "./services/RenameToUidService";
export { StatusTimestampService } from "./services/StatusTimestampService";
export {
  type FrontmatterOrderSpec,
  type OrderSpecLoader,
  registerOrderSpecLoader,
  clearOrderSpecLoader,
  loadDefaultSpec,
  orderProperties,
} from "./services/OrderSpecResolver";
export {
  PropertySchemaResolver,
  type PropertySchema,
  type PropertySchemaOption,
  type PropertySchemaValidation,
  type ISPARQLQueryable,
} from "./services/PropertySchemaResolver";
export { ClassHierarchyResolver } from "./services/ClassHierarchyResolver";
export {
  EnumValueResolver,
  type EnumValue,
} from "./services/EnumValueResolver";
export {
  GenericAssetCreationService,
  type GenericAssetCreationConfig,
  type AssetPropertyDefinition,
  type AssetBuildResult,
  type ClassRefResolver,
} from "./services/GenericAssetCreationService";
export { ArchiveAssetService } from "./services/ArchiveAssetService";
export { FixMissingLabelService } from "./services/FixMissingLabelService";
export {
  GraphQueryService,
  type GraphQueryServiceConfig,
} from "./services/GraphQueryService";
export {
  TypeRegistry,
  type TypeRegistryConfig,
} from "./services/TypeRegistry";
export { SPARQL_PREFIXES } from "./services/SparqlPrefixes";

// Utilities exports
export { FrontmatterService } from "./utilities/FrontmatterService";
// serializeYamlScalar — quote-when-needed YAML scalar serializer (issue #3748/#3750).
// Exposed so CLI-side mutation primitives (e.g. `set-property`, issue #3795) can
// pre-format values the same way the create / property_set paths do before
// handing them to FrontmatterService.updateProperty (which writes verbatim).
// quoteYamlString — the always-quoted, escaped form (`\" \\ \n \r \t \xNN \uNNNN`) that
// property_append (#4250) and the RenameToUidService flow-array alias site
// (ticket 77ffc37a) hand to FrontmatterService.updateProperty; the CLI batch
// update-label writer went with the dead BatchExecutor (ticket 99a904a9).
// isUnquotedWikilink — the ONE "is this value a bare, flow-sequence-shaped
// wikilink?" predicate (req 29e0d1b6). Exposed so every writer that takes its
// value from a caller refuses the same shape: the property_set step in
// GroundingExecutor and the service_call updateProperty factory in
// packages/services (req 61e3441e, issue #4520).
// isEmptyPropertyValue / emptyPropertyValueForm — the ONE "does this value
// write a key that looks like a CLEARED property?" predicate (req
// 5d2c7ede-b053-4dac-a667-7c4f5e4b22da, issue #4516). Exposed for the two
// writers it can reach: `cli set-property` and the service_call updateProperty
// factory in packages/services. The property_set / property_append groundings
// do NOT use it — their value is string-typed, so its list/null branches are
// unreachable there.
export {
  quoteYamlString,
  serializeYamlScalar,
  scalarTypingForRange,
  isUnquotedWikilink,
  isEmptyPropertyValue,
  emptyPropertyValueForm,
  type DeclaredRangeTyping,
  STRING_SCALAR_PROPERTIES,
} from "./utilities/yamlScalar";
// List-item helpers of `property_append` (#4379, ems__Bug 530f895d), exposed for
// `cli set-property --append` (req 0aaee5d2-d0ab-4bb3-8cae-4a8189187352): ONE
// identity of a list item for both writers, not a copy in the CLI.
export {
  decodeYamlSequenceItem,
  listItemIdentity,
  blockScalarAsSequenceItem,
} from "./utilities/yamlScalar";
// Tolerant YAML frontmatter parse (#3800) — bare yaml.load throws on a
// duplicated mapping key → the whole asset collapses to {} at every read
// (invisible & unrepairable). Retries `{ json: true }` (last-wins) on throw.
export { parseYamlFrontmatterTolerant } from "./utilities/parseYamlFrontmatter";
// The ONE "is a frontmatter block present?" predicate (req `1dfbd427`, #4453) —
// CRLF-tolerant fences + a single leading BOM skipped for matching.
export {
  matchFrontmatterBlock,
  frontmatterBlockBody,
  leadingBomLength,
} from "./utilities/frontmatterBlock";
export type { FrontmatterBlockMatch } from "./utilities/frontmatterBlock";
// rename-to-uid wikilink rewrite — ONE carrier for CLI and plugin `updateLinks`
// (ems__Bug 7688ef23): anchors kept, alias dropped, code/embeds skipped.
export { rewriteWikilinksInContent } from "./utilities/wikilinkRewrite";
export { DateFormatter } from "./utilities/DateFormatter";
export { WikiLinkHelpers } from "./utilities/WikiLinkHelpers";
// Class subsumption over frontmatter `exo__Class_superClass` edges (req
// 15f48fa1) — the reference-picker candidate resolver's downward closure.
export {
  resolveSubsumedClassKeys,
  instanceClassMatches,
  extractClassRefTarget,
  type ClassDefinitionLike,
} from "./utilities/ClassSubsumption";
export { MetadataHelpers } from "./utilities/MetadataHelpers";
export { MetadataExtractor } from "./utilities/MetadataExtractor";
export { EffortSortingHelpers } from "./utilities/EffortSortingHelpers";
export {
  FilenameValidator,
  type FilenameValidationResult,
  type FilenameValidationOptions,
} from "./utilities/FilenameValidator";

// Infrastructure exports
export {
  RDFSerializer,
  type RDFSerializationFormat,
  type RDFSerializeOptions,
  type RDFStreamOptions,
  type RDFDeserializeOptions,
} from "./infrastructure/rdf/RDFSerializer";
export { NullLogger } from "./infrastructure/NullLogger";
export { vaultPathToIRI, iriToVaultPath, OBSIDIAN_VAULT_SCHEME } from "./infrastructure/vault/iri";
export { InMemoryTripleStore, rdfTripleKey } from "./infrastructure/rdf/InMemoryTripleStore";

// Domain RDF model exports (for CLI/external consumers)
export { IRI as DomainIRI } from "./domain/models/rdf/IRI";
export { Literal as DomainLiteral } from "./domain/models/rdf/Literal";
export { BlankNode as DomainBlankNode } from "./domain/models/rdf/BlankNode";
export { Triple as DomainTriple } from "./domain/models/rdf/Triple";
export { RDFVocabularyMapper } from "./infrastructure/rdf/RDFVocabularyMapper";
export { RDFSInferenceEngine } from "./infrastructure/rdf/RDFSInferenceEngine";
export { NonInheritablePropertyRegistry } from "./services/NonInheritablePropertyRegistry";
export { PropertyCardinalityRegistry } from "./services/PropertyCardinalityRegistry";
export { PrototypeChainMaterializer, INFERRED_GRAPH } from "./services/PrototypeChainMaterializer";
export {
  IRICanonicalizer,
  type CanonicalizationResult,
} from "./services/IRICanonicalizer";
export {
  derivePath,
  deriveUrl,
  deriveLegacyFlatPath,
} from "./services/AssetSpacePathDeriver";
export {
  discoverFileSpaceExclusions,
  frontmatterDeclaresFileSpace,
  FILE_SPACE_CLASS_UID,
  type FileSpaceDiscoveryResult,
  type FileSpaceDiscoveryVault,
} from "./services/FileSpaceDiscovery";
export {
  LazyAssetGraphLoader,
  MAX_LAZY_DEPTH,
  type INoteConverter,
} from "./services/LazyAssetGraphLoader";
export type { IFileResolver } from "./interfaces/IFileResolver";
export { SourceAnnotator, SOURCE_VARIABLE, type TripleSource } from "./services/SourceAnnotator";
export {
  NoteToRDFConverter,
  normaliseExcludedFolders,
  isPathExcluded,
  UNPREFIXED_ASSET_FIELDS,
  LEGACY_UNPREFIXED_ASSET_FIELDS,
  LEGACY_YAML_KEYS,
  canonicalYamlKey,
  // Issue #4219 — the indexer and the CLI's wikilink validator must agree on
  // what is NOT a link; sharing the predicate keeps them from drifting apart.
  isPosixBracketExpression,
  type ExocortexInvariantCode,
  type ExocortexInvariantViolation,
} from "./services/NoteToRDFConverter";

// SPARQL Engine exports
export { ExoQLParser, SPARQLParser, SPARQLParseError, type SPARQLQuery, type SelectQuery, type ConstructQuery, type Update, type UpdateOperation, type ExtendedDescribeQuery, type ParseResult } from "./infrastructure/sparql/SPARQLParser";
export { DescribeOptionsTransformer, DescribeOptionsTransformerError, type DescribeOptions, type DescribeTransformResult } from "./infrastructure/sparql/DescribeOptionsTransformer";
export { ExoQLAlgebraTranslator, AlgebraTranslator } from "./infrastructure/sparql/algebra/AlgebraTranslator";
export { AlgebraOptimizer } from "./infrastructure/sparql/algebra/AlgebraOptimizer";
export { AlgebraSerializer } from "./infrastructure/sparql/algebra/AlgebraSerializer";
export {
  analyzeAlgebraPredicates,
  analyzeParsedQuery,
  computeSubPropertyIndex,
  CLASS_BRIDGE_SKELETON,
  SUB_PROPERTY_DECLARATION_SKELETON,
  type PredicateAnalysis,
  type PredicateAnalysisContext,
  type PredicateSource,
  type FullLoadReason,
} from "./infrastructure/sparql/analysis/QueryPredicateAnalyzer";
export type {
  AlgebraOperation,
  BGPOperation,
  ConstructOperation,
  DescribeOperation,
  Triple as AlgebraTriple,
} from "./infrastructure/sparql/algebra/AlgebraOperation";
export { BGPExecutor } from "./infrastructure/sparql/executors/BGPExecutor";
export { FilterExecutor } from "./infrastructure/sparql/executors/FilterExecutor";
export { OptionalExecutor } from "./infrastructure/sparql/executors/OptionalExecutor";
export { UnionExecutor } from "./infrastructure/sparql/executors/UnionExecutor";
export { ConstructExecutor } from "./infrastructure/sparql/executors/ConstructExecutor";
export { DescribeExecutor, type DescribeExecutorOptions } from "./infrastructure/sparql/executors/DescribeExecutor";
export { ExoQLQueryExecutor, QueryExecutor } from "./infrastructure/sparql/executors/QueryExecutor";
export type { AggregateSkip } from "./infrastructure/sparql/executors/AggregateExecutor";
export { formatAggregateSkipNotice, aggregateSkipNoticeForEntry } from "./infrastructure/sparql/executors/aggregateSkipNotice";
export { UpdateExecutor, UpdateExecutorError, type UpdateResult } from "./infrastructure/sparql/executors/UpdateExecutor";
export { SolutionMapping } from "./infrastructure/sparql/SolutionMapping";
export { BuiltInFunctions } from "./infrastructure/sparql/filters/BuiltInFunctions";
export { AggregateFunctions } from "./infrastructure/sparql/aggregates/AggregateFunctions";
export {
  CustomAggregateRegistry,
  CustomAggregateError,
  type CustomAggregate,
  type AggregateState,
  type Term as AggregateTerm,
} from "./infrastructure/sparql/aggregates/CustomAggregateRegistry";
export {
  BUILT_IN_AGGREGATES,
  EXO_AGGREGATE_NS,
  medianAggregate,
  varianceAggregate,
  stddevAggregate,
  modeAggregate,
  createPercentileAggregate,
  getNumericValue,
  createDecimalLiteral,
  createDoubleLiteral,
} from "./infrastructure/sparql/aggregates/BuiltInAggregates";
export { QueryPlanCache } from "./infrastructure/sparql/cache/QueryPlanCache";
export {
  SPARQLResultCache,
  createSPARQLResultCache,
  type SPARQLResultCacheOptions,
  type SPARQLResultCacheStats,
  type CacheableResult,
} from "./infrastructure/sparql/cache/SPARQLResultCache";
export {
  IncrementalIndexer,
  createIncrementalIndexer,
  type IncrementalIndexerOptions,
  type IncrementalIndexerStats,
  type FileChange,
  type ChangeType,
} from "./infrastructure/sparql/cache/IncrementalIndexer";
export {
  ResultSerializer,
  type ResultOutputFormat,
  type ResultSerializeOptions,
  type JSONResultBinding,
  type JSONResultSet,
} from "./infrastructure/sparql/serializers/ResultSerializer";
export { CaseWhenTransformer, CaseWhenTransformerError } from "./infrastructure/sparql/CaseWhenTransformer";
export { VaultPrefixTransformer } from "./infrastructure/sparql/VaultPrefixTransformer";
export {
  FilterContainsOptimizer,
  type ContainsUUIDPattern,
  type OptimizationHint,
} from "./infrastructure/sparql/optimization/FilterContainsOptimizer";

// Interfaces exports
export type {
  IFileSystemAdapter,
  IFileSystemReader,
  IFileSystemWriter,
  IFileSystemMetadataProvider,
  IFileSystemDirectoryManager,
} from "./interfaces/IFileSystemAdapter";
export {
  FileNotFoundError,
  FileAlreadyExistsError,
} from "./interfaces/IFileSystemAdapter";
export type {
  IVaultAdapter,
  IVaultFileReader,
  IVaultFileWriter,
  IVaultFileRenamer,
  IVaultFolderManager,
  IVaultFrontmatterManager,
  IVaultLinkResolver,
  IFile,
  IFileStat,
  IFolder,
  IFrontmatter,
} from "./interfaces/IVaultAdapter";
export type { IVaultContext } from "./interfaces/IVaultContext";
export type {
  IMultiVaultManager,
  VaultChangeCallback,
} from "./interfaces/IMultiVaultManager";
export type {
  ITripleStore,
  ITransaction,
  GraphName,
} from "./interfaces/ITripleStore";
export {
  TripleAlreadyExistsError,
  TripleNotFoundError,
  TransactionError,
} from "./interfaces/ITripleStore";

// DI Interfaces exports
export {
  liveClock,
  frozenClock,
  type IClock,
} from "./services/IClock";
export {
  liveUidGenerator,
  seededUidGenerator,
  nameBasedUid,
  EXOCORTEX_NAME_UID_NAMESPACE,
  type IUidGenerator,
} from "./services/IUidGenerator";
export type { ILogger } from "./interfaces/ILogger";
export type { IQueryBodyResolver } from "./interfaces/IQueryBodyResolver";
export type { IEventBus } from "./interfaces/IEventBus";
export type { IConfiguration } from "./interfaces/IConfiguration";
export type { IVaultSettings } from "./interfaces/IVaultSettings";
export {
  VaultSettings,
  DEFAULT_OWNER_IDENTITY,
  DEFAULT_INBOX_FOLDER,
  DEFAULT_FLEETING_NOTE_CLASS_UID,
  type VaultSettingsConfig,
} from "./services/VaultSettings";
export type { INotificationService } from "./interfaces/INotificationService";
export { DI_TOKENS, type DIToken } from "./interfaces/tokens";

// DI Container exports
export {
  registerCoreServices,
  createChildContainer,
  getContainer,
  resetContainer,
  container,
  type DependencyContainer,
} from "./infrastructure/container";

// Types exports
export type { SupervisionFormData } from "./types/SupervisionFormData";

// Memory management exports
export {
  // Types
  NODE_FLAGS,
  DEFAULT_COLORS,
  // StringTable
  StringTable,
  // CompactGraphStore
  CompactGraphStore,
  // MemoryPool
  MemoryPool,
  getGlobalPool,
  resetGlobalPool,
  // StreamingLoader
  StreamingLoader,
  createStreamingSource,
} from "./infrastructure/memory";

export type {
  CompactNodeData,
  CompactEdgeData,
  CompactGraphStoreConfig,
  MemoryStats,
  NodeUpdate,
  BatchUpdateResult,
  ChunkNode,
  ChunkEdge,
  GraphChunk,
  StreamingProgressEvent,
  StreamingProgressCallback,
  MemoryPoolConfig,
  PoolStats,
  StreamingLoaderConfig,
  LoaderState,
} from "./infrastructure/memory";

// ExoQL public API
export { ExoQL, ExoQLError, type OwnFilterConfig } from "./exoql";
// req cfbc7a44 — `query --read-only` judges the parsed AST with the same allowlist as exoql__Query.
export { validateExoQLAllowlist, ExoQLForbiddenKeywordError } from "./exoql";

// Layout / LayoutBlock (RFC exo__Layout Phase 1 — 6628d78a-78a9-473c-ace3-e9b6d28750d1)
export {
  LAYOUT_CLASS_IRI,
  LAYOUT_CLASS_UID,
  createLayoutFromFrontmatter,
  isLayout,
  isLayoutFrontmatter,
  type CreateLayoutOptions,
  type Layout,
} from "./domain/layout";

export {
  BACKLINKS_TABLE_BLOCK_CLASS_IRI,
  BACKLINKS_TABLE_BLOCK_CLASS_UID,
  DAILY_EFFORTS_BY_CLASS_BLOCK_CLASS_IRI,
  DAILY_EFFORTS_BY_CLASS_BLOCK_CLASS_UID,
  PROPERTIES_BLOCK_CLASS_IRI,
  PROPERTIES_BLOCK_CLASS_UID,
  createLayoutBlockFromFrontmatter,
  isBacklinksTableBlock,
  isDailyEffortsByClassBlock,
  isLayoutBlockFrontmatter,
  isPropertiesBlock,
  isQueryTableBlock,
  QUERY_TABLE_BLOCK_CLASS_IRI,
  QUERY_TABLE_BLOCK_CLASS_UID,
  QUERY_TABLE_BLOCK_DEFAULT_EMPTY_TEXT,
  QUERY_TABLE_BLOCK_DEFAULT_LIMIT,
  assembleLayoutBlocks,
  type BacklinksTableBlock,
  type CreateLayoutBlockOptions,
  type DailyEffortsByClassBlock,
  type DailyEffortsPartition,
  type LayoutBlock,
  type LayoutBlockBase,
  type PropertiesBlock,
  type QueryTableBlock,
} from "./domain/layout";

// pn__DailyNote section toggles (RFC pn__DailyNote toggles — req a38ac95b):
// per-block visibility merge + day-efforts class partition.
export {
  BUILTIN_DAILY_EFFORTS_VISIBILITY,
  DAILY_EFFORTS_OVERRIDE_KEYS,
  coerceVisibilityOverride,
  resolveBlockVisibility,
  resolveDailyEffortVisibility,
  EMS_ACTION_CLASS_UID,
  classListMatches,
  EMS_PROJECT_CLASS_UID,
  partitionDailyEffortsByClass,
  type DailyEffortsPartitioned,
} from "./domain/layout";

export {
  LayoutSelector,
  selectByPriority,
  type LayoutSelectorOptions,
  type LayoutSelectorSource,
} from "./application/services/LayoutSelector";

// RFC 40ac205a phase 1 (req 48009c63) — an asset's relations by its Layout,
// computed in the core; the plugin draws them, the CLI returns them.
export {
  ExoLayoutRepository,
  type ExoLayoutEventHandler,
  type ExoLayoutLogger,
  type ExoLayoutRepositoryOptions,
  type ExoLayoutSnapshot,
  type ExoLayoutVaultAdapter,
} from "./application/services/ExoLayoutRepository";
export {
  getReifiedRelations,
  labelToSymbolicIRI,
  symbolicIriToPropertyKey,
  predicateKeyFromLabelObjects,
  reifiedPredicateFrontmatterKey,
  type ReifiedRelation,
  type ReifiedRelationsAsset,
  type GetReifiedRelationsParams,
} from "./application/relations/reifiedRelations";
export {
  collectAssetRelations,
  getReifiedRelationsGated,
  isNonRelationPredicate,
  mergeReifiedRelations,
  predicateIriToKey,
  referencingPropertiesByName,
  REIFICATION_PLUMBING_KEYS,
  type AssetRelationsPort,
  type CollectAssetRelationsTarget,
  type CollectedRelation,
  type ReifiedRelationsSource,
  type RelationsPortFile,
} from "./application/relations/collectAssetRelations";
export {
  RELATION_STATUS_CANCELLED,
  RELATION_STATUS_DONE,
  RELATION_STATUS_TRASHED,
  DEFAULT_CLOSED_RELATION_STATUSES,
  DEFAULT_HIDDEN_RELATION_STATUSES,
  DEFAULT_RELATION_STATUS_POLICY,
  canonicalRelationRef,
  classifyRelationStatus,
  isHiddenInDefaultView,
  referencesAny,
  type RelationStatusPolicy,
  type RelationStatusRef,
  type RelationStatusVerdict,
  type RelationUidResolver,
} from "./application/relations/relationStatus";
export {
  MAX_SUPERCLASS_DEPTH,
  backlinksBlockStatusPolicy,
  buildAssetRelationsView,
  computeRelationsRemainder,
  firstValueVaultPath,
  layoutRemainderExclusions,
  matchesRowClass,
  queryPropertiesBoundToCurrentAsset,
  relationRowKey,
  resolveLayoutBlocks,
  rowClasses,
  selectBacklinksBlockRows,
  selectQueryBlockRows,
  type AssetRelationsView,
  type AssetRelationsViewInput,
  type BacklinksBlockSelection,
  type QueryBlockSelection,
  type QueryRowAssetView,
  type QuerySelectedRow,
  type RelationRowAsset,
  type RelationRowContext,
  type RelationRowLike,
  type RelationsViewBlock,
  type RelationsViewGroup,
  type RelationsViewRow,
  type RemainderExclusions,
  type SelectedRelationRow,
} from "./application/relations/layoutRelations";

// Error exports
export * from "./domain/errors";

// SHACL-lite validation engine (RFC 82a72aca)
export {
  NAMESPACE_PREFIX_MAP,
  TripleClassHierarchy,
  domainToAlgebraTriples,
  labelToOntologyIRI,
  validateShaclStore,
} from "./services/TripleClassHierarchy";
export { ShapeLoader, type ShapeJSONCache } from "./services/ShapeLoader";
export { ShapeRegistry, type Shape } from "./services/ShapeRegistry";
export { Namespace } from "./domain/models/rdf/Namespace";
export {
  validate as shaclValidate,
  extractUidFromIRI as shaclExtractUidFromIRI,
  ShapeRegistry as ShaclShapeRegistry,
  type ValidationReport,
  type Violation,
  type ClassHierarchy,
  type Severity,
  type Shape as ShaclShape,
  type ValidatorOptions,
} from "./services/ShaclLiteValidator";
export * from "./application/errors";

// Profile apply confirmation contract (RFC 22b50a17 Phase 1b)
export type {
  IConfirmGate,
  ApplyPlan,
} from "./services/profile";

// USTAR-aware tarball parser (honours the ustar `prefix` field that nanotar
// 0.3.0 drops — fixes private-repo AssetSpace pulls with full-SHA wrappers).
export {
  parseTarball,
  parseTarballGzip,
  type TarballEntry,
} from "./infrastructure/tarball/parseTarball";

// Transport-agnostic GitHub "create commit" core (Git Data API, 4-call chain).
// Shared by the Obsidian plugin (requestUrl transport) and the CLI (fetch
// transport) — the single iOS-portable commit+push implementation.
export {
  restCreateCommit,
  isBinaryPayload,
  type BinaryFilePayload,
  type CommitFileContent,
  type RestCommitRequest,
  type RestCommitResponse,
  type RestCommitTransport,
  type RestCreateCommitParams,
  type RestResponseType,
} from "./infrastructure/github/restCommit";

// Platform-agnostic AssetSpace mount/unmount core (Issue #3423 — Option A
// hexagonal consolidation). The single mount pipeline (fetch → wrapper → SHA →
// zip-slip → materialize) + `.gitmodules` text transforms, shared by the plugin
// (RestAssetSpaceMount: DataAdapter + requestUrl) and the CLI
// (BootstrapAssetSpaceService: Node fs + fetch) via injected ports.
export {
  mountAssetSpaceFiles,
  parseMountArchive,
  parseSingleRootArchive,
  discoverWrapperDir as discoverAssetSpaceWrapperDir,
  extractShaFromWrapper as extractAssetSpaceSha,
  appendGitmodulesEntry,
  stripGitmodulesEntry,
  escapeGitmodulesRegex,
  type FileSystemPort,
  type HttpClient as AssetSpaceHttpClient,
  type MountFile,
  type MountResult,
  type MountAssetSpaceParams,
  type MountProgressPhase,
  type MountFileProgress,
  MATERIALIZE_PROGRESS_INTERVAL,
  MATERIALIZE_PROGRESS_MIN_FILES,
  type GitmodulesAppendResult,
} from "./services/assetspace/AssetSpaceMount";

// RFC daa1988f Ф1 — the device store of asset-space revisions (req 842520ce):
// one root per audience, a revision per directory tree keyed
// host/owner/repo@full sha, manifest written last; the Node port is built
// from modules the caller hands in (no Node import here — ADR MOBILE-001).
export {
  AssetSpaceStore,
  type StoreFileInput,
  type PutRevisionMeta,
  type PutRevisionResult,
  type MaterializeResult,
  type ReadRevisionResult,
  type VerifyReport,
  type StoreStats,
  type GcRoot,
  type GcOptions,
  type GcReport,
  type AssetSpaceStoreOptions,
} from "./services/store/AssetSpaceStore";
export {
  StoreRegistry,
  AudienceMismatchError,
  StoreRegistryBusyError,
  STORE_REGISTRY_FILENAME,
  STORE_REGISTRY_LOCK_FILENAME,
  STORE_REGISTRY_LOCK_DEFAULT_WAIT_MS,
  STORE_REGISTRY_LOCK_STALE_MS,
  STORE_REGISTRY_LOCK_MAX_WAIT_MS,
  type RegisteredVault,
  type DeclaredRepository,
  type StoreRegistryOptions,
} from "./services/store/StoreRegistry";
// RFC a9bfd970 §7 L12 — the audience rule of a repository (req f4d7a278).
export {
  REPOSITORY_AUDIENCES_FILENAME,
  RepositoryAudienceError,
  RepositoryAudiencesUnreadableError,
  canonicalDeclarationKey,
  checkRepositoryAudience,
  repositoryAudienceKey,
} from "./services/store/repositoryAudience";
export {
  createNodeStoreFs,
  type NodeFsPromisesLike,
  type NodePathLike,
  type NodeStoreFsDeps,
} from "./services/store/nodeStoreFs";
export {
  StoreMissError,
  StoreWriteError,
  StoreRevisionBusyError,
  StoreCorruptError,
  DEFAULT_STORE_HOST,
  isFullSha,
  assertAudience,
  assertRevisionKey,
  formatRevisionKey,
  parseRevisionKey,
  parseRevisionManifest,
  type RevisionKey,
  type ManifestFile,
  type RevisionManifest,
  type RevisionSource,
  type StoreDirEntry,
  type StoreFsPort,
  type StoreSha1,
} from "./services/store/storeTypes";
// RFC daa1988f Ч2 — the revision an offline mount places (CLI and plugin).
export {
  OfflineMountError,
  chooseOfflineRevision,
  type OfflineRevision,
} from "./services/store/offlineRevision";
// RFC daa1988f Ф1 (req 5822b8f4) — mounting through a staging folder: the
// vault-relative staging / in-progress marker paths both sync gates read, and
// the watermark a mount records last.
export {
  MOUNT_STAGING_ROOT,
  mountStagingPath,
  mountMarkerPath,
  parseMountMarker,
  watermarkForMountedTree,
  unsentLocalChanges,
  REMOVAL_IGNORED_NAMES,
  type MountMarker,
  type MountedTreeFile,
  type UnsentLocalChange,
} from "./services/store/mountStaging";
// RFC daa1988f Ч2 — the removal check of a profile switch, shared by the CLI
// and the plugin (desktop and iPhone).
export {
  REMOVAL_TAIL,
  REMOVING_ROOT,
  PLUGIN_MOUNTS_ROOT,
  pluginMountMarkerPath,
  UNSENT_PATHS_SHOWN,
  checkRemoval,
  gitHubRemovalTreeReader,
  removalCopyPath,
  describeRemovalLosses,
  formatRemovalRefusal,
  hashRemovalFolder,
  removalFolderLosses,
  removalLossesOf,
  removalOwnerRepoOf,
  type HashedFolder,
  type RemovalCheck,
  type RemovalCheckPorts,
  type RemovalFolderEntry,
  type RemovalFolderPort,
  type RemovalLoss,
  type RemovalRefusal,
  type RemovalRemoteTreeReader,
  type RemovalWording,
} from "./services/store/removalCheck";

// ExoSync A1 — platform-free sync core (RFC 4e4dc453): ChangeDetector
// (uid-keyed diff vs per-device watermark, D8/D18/D22) + SyncEngine
// (pull→no-conflict→push orchestration over the existing restCreateCommit
// primitive, D3/D12/D16/D19). Consumed via injected ports (transport,
// local files, watermark store, materialization gate, sha1).
export {
  detectChanges,
  extractAssetUid,
  type DetectChangesParams,
} from "./services/sync/ChangeDetector";
export { promiseWithDeadline } from "./utilities/promiseWithDeadline";
export { gitBlobSha } from "./services/sync/gitBlobSha";
// Conditional GitHub reads (req af002ec4, #3975) — an unchanged resource
// answers 304, and GitHub does not charge the primary rate limit for it.
export {
  CONDITIONAL_STORE_FILENAME,
  ConditionalRequestCache,
  conditionalCacheKey,
  withConditionalRequests,
  type ConditionalEntry,
  type ConditionalRequestCacheOptions,
  type ConditionalRequestStats,
  type ConditionalStoreIO,
} from "./services/sync/conditionalRequestCache";
// Content-addressed cache for IMMUTABLE git objects (req 086df113, #4410) —
// a `commits`/`trees`/`blobs` read by SHA can never change, so a hit costs no
// network request at all. Mutable `git/refs` is deliberately NOT cached (that
// class is served by conditional requests, #3975).
export {
  ImmutableObjectCache,
  parseImmutableObjectUrl,
  withImmutableObjectCache,
  type ImmutableObjectCacheOptions,
  type ImmutableObjectRef,
  type ImmutableObjectType,
  type ObjectCacheEntry,
  type ObjectCacheIO,
  type ObjectCacheStats,
} from "./services/sync/immutableObjectCache";
// dedup-uids (#3477) shared platform-free core (#3676) — report + fix semantics
// composed by BOTH the CLI `runDedupUids` (Node enumeration) and the in-plugin
// «Deduplicate uids» command (vault.adapter enumeration). Desktop↔Mobile parity.
export {
  rewriteAssetUid,
  findDuplicateUidGroups,
  planDuplicateUidFix,
  type DedupUidFile,
  type DedupUidGroup,
  type DedupUidRewrite,
} from "./services/sync/dedupUids";
export {
  getBlobBytes,
  getBlobText,
  getCommitInfo,
  getHeadSha,
  getTree,
  type RemoteCommitInfo,
  type RemoteTreeEntry,
} from "./services/sync/githubRepoReader";
// Remote-repository port of ExoSync (req 8523b2d5, RFC abf58840 §Ч1) and its
// GitHub provider — the existing Git Data path behind one interface.
export type {
  ArchiveOptions,
  CommitBatchParams,
  RemoteArchive,
  RemoteCaps,
  RemoteCommit,
  RemoteErrorKind,
  RemoteRepository,
} from "./services/sync/remote/RemoteRepository";
export {
  GITHUB_CAPS,
  GitHubRemoteRepository,
  classifyGitHubError,
  type GitHubRemoteRepositoryOptions,
} from "./services/sync/remote/GitHubRemoteRepository";
export {
  GITLAB_CAPS,
  GITLAB_COMMIT_BODY_LIMIT_BYTES,
  GITLAB_GRAPHQL_BLOB_BATCH,
  GITLAB_PATH_PROBE_LIMIT,
  GITLAB_REF_NOT_FOUND_HINT,
  GITLAB_MIN_VERSION,
  GitLabRemoteError,
  GitLabRemoteRepository,
  classifyGitLabError,
  gitLabRemoteFor,
  parseGitLabVersion,
  type GitLabRemoteRepositoryOptions,
  type RevisionFilesOptions,
} from "./services/sync/remote/GitLabRemoteRepository";
// Staleness of a PARKED AssetSpace (req 75dba148): a frozen mount never
// converges, so the one explicit «am I in sync?» probe has to say how far it
// drifted. Platform-free on purpose — the CLI consumes it today, a plugin
// surface can consume the SAME verdict later without duplicating the logic.
export {
  checkParkedStaleness,
  type ParkedFreshness,
  type ParkedStalenessDeps,
  type ParkedStalenessVerdict,
} from "./services/sync/parkedStaleness";
// `isNonFastForwardError` is NOT re-exported any more: it is @deprecated since
// RFC abf58840 Ф1 (#4695 — the engine decides a push retry by the port's
// classify), and naming it here tripped @typescript-eslint/no-deprecated, so
// lint-staged (--max-warnings=0) refused every commit to this file. No CLI,
// plugin or services code imports it; core tests take it from the module.
export {
  DEFAULT_MAX_PUSH_RETRIES,
  DEFAULT_LOCAL_MANIFEST_REHASH_MS,
  SyncEngine,
  orderChildrenFirst,
  syncProgressPhaseText,
  type SyncEngineDeps,
  type SyncProgressDetail,
  type SyncProgressEvent,
  type SyncProgressFn,
  type SyncProgressPhase,
} from "./services/sync/SyncEngine";
// ExoSync Phase 0 (measure-first) — per-phase wall-clock instrumentation.
// Engine attributes every REST round-trip / SHA-1 digest / file read into a
// phase bucket; consumers aggregate + format the breakdown for the device.
export {
  SyncPhaseTimer,
  SYNC_PHASES,
  classifyRestPhase,
  emptyTimings,
  addTimings,
  aggregateTimings,
  totalMs,
  dominantPhase,
  fmtMs,
  formatTimingsLine,
  formatRepoTimings,
  formatQuota,
  type SyncPhase,
  type SyncPhaseCounts,
  type SyncPhaseTimings,
  type RateLimitSnapshot,
  type NowFn,
} from "./services/sync/SyncPhaseTimer";
// ExoSync quarantine resolver (finding a0a3d1d6) — the user-facing reconcile
// the engine announced but never built. Device-local-first (watermark pins +
// disk + AssetSpace head), one-action convergent resolution, zero-loss.
export {
  QuarantineResolver,
  backupPathFor,
  type ConflictDetail,
  type PinClassification,
  type PinnedPath,
  type PinnedPathKind,
  type QuarantineResolverDeps,
  type ResolvableConflict,
  type ResolveChoice,
  type ResolveResult,
} from "./services/sync/QuarantineResolver";
export {
  DEFAULT_MAX_FILE_BYTES,
  InMemoryQuarantineStore,
  contentEquals,
  isFileSpaceSyncablePath,
  isSyncablePath,
  type AssetChange,
  type ChangeDetectionResult,
  type LocalFilesPort,
  type LocalManifestEntry,
  type LocalManifestRecord,
  type LocalManifestStorePort,
  type MaterializationCheck,
  type MaterializationCheckPort,
  type MergeConflictInput,
  type MergeDecision,
  type MergeLayerPort,
  type MountBaseStorePort,
  type PullOnlyMirrorReport,
  type QuarantineEntry,
  type QuarantinePort,
  type RepoSyncResult,
  type Sha1Fn,
  type SpaceKind,
  type SyncContent,
  type SyncDirection,
  type SyncRepoSpec,
  type WatermarkFileEntry,
  type WatermarkRecord,
  type WatermarkStorePort,
} from "./services/sync/syncTypes";
// ExoSync Phase 1 (perf) — device-local mtime-manifest store: skips reading +
// re-hashing files whose (mtime,size) are unchanged since the last sync.
export {
  FileLocalManifestStore,
  LOCAL_MANIFEST_STORE_FILENAME,
} from "./services/sync/FileLocalManifestStore";
// ExoSync A2 — StructuredMerger (3-way frontmatter per-key + D20 set-union
// tombstones + D21 structured body merge) over the generic diff3 helper.
export { diff3, type Diff3Result } from "./services/sync/diff3";
export {
  StructuredMerger,
  splitSections,
  type AssetMergeInput,
  type AssetMergeOutcome,
  type YamlCodec,
  type LocalTimeToEpoch,
  type StructuredMergerOptions,
} from "./services/sync/StructuredMerger";
// ExoSync A2 — open-world mounted-scope SHACL merge-gate over the existing
// ShaclLiteValidator (no new validator; refs into unmounted spaces pass).
export {
  MergeShaclGate,
  type MergeGateVerdict,
  type MergeShaclGateDeps,
  type TriplesForContentFn,
} from "./services/sync/MergeShaclGate";
// ExoSync A2 — production MergeLayerPort composition: StructuredMerger +
// optional SHACL gate; unresolvable/invalid merges quarantine (D17).
export { GatedStructuredMerger } from "./services/sync/GatedStructuredMerger";
// ExoSync A3 — durable stores + engineering baseline (RFC 4e4dc453):
// synced quarantine repo (D17), durable watermark (D8/D22), credential
// contract + auth detection (VL#10/R8), rate-limit backoff (R6),
// secret-scan (R5).
export {
  FileWatermarkStore,
  WATERMARK_STORE_FILENAME,
  type WatermarkFileIO,
} from "./services/sync/FileWatermarkStore";
export {
  foreignWatermarkHost,
  labelWatermark,
  specSourceHost,
  watermarkSourceHost,
} from "./services/sync/watermarkHost";
export {
  FileMountBaseStore,
  MOUNT_BASE_STORE_FILENAME,
} from "./services/sync/FileMountBaseStore";
export {
  isAuthError,
  type CredentialStorePort,
} from "./services/sync/CredentialStore";
export {
  isRateLimitError,
  withRateLimitBackoff,
  createRateLimitBudget,
  MIN_RATE_LIMIT_WAIT_MS,
  DEFAULT_MAX_RETRIES,
  type BackoffOptions,
  type RateLimitBudget,
} from "./services/sync/transportBackoff";
// RFC 6a1a6518 A — GitHub rate-limit header extraction + error enrichment
// (both transports attach Retry-After / x-ratelimit-* to the thrown error,
// preserving .message; the backoff honors the exact wait).
export {
  caseInsensitiveHeaderGetter,
  parseRetryAfterMs,
  extractRateLimitFields,
  getRateLimitFields,
  attachRateLimitFields,
  enrichRateLimitError,
  type RateLimitErrorFields,
  type HeaderGetter,
} from "./infrastructure/github/rateLimitHeaders";
export {
  redactSecrets,
  scanForSecrets,
  type SecretFinding,
} from "./services/sync/secretScan";
export {
  GITHUB_TOKEN_SOURCE,
  GITLAB_TOKEN_PREFIXES,
  GITLAB_TOKEN_SOURCE,
  MIN_SECRET_LENGTH,
  TOKEN_REDACTED,
  redactTokens,
} from "./services/sync/tokenRedaction";
export {
  GITHUB_API_BASE,
  PlatformApiBaseError,
  platformApiBase,
} from "./services/sync/platformApiBase";
// Device-local conflict cache (offline-resolution foundation): a QuarantinePort
// that persists the 3 versions of every conflict to a `.local.` (Sync-excluded)
// file so the resolver can work offline. It is the SOLE durable quarantine sink
// (the synced git-repo quarantine store was retired — offline-resolution program).
export {
  LocalConflictCacheStore,
  CONFLICT_CACHE_STORE_FILENAME,
  type ConflictCacheReadPort,
  type ConflictCacheRecord,
  type LocalConflictCacheStoreDeps,
} from "./services/sync/LocalConflictCacheStore";
// Deferred-push outbox (offline conflict resolution): resolutions made offline
// queue here; the engine flushes them on the next sync with a TOCTOU guard.
export {
  LocalOutboxStore,
  OUTBOX_STORE_FILENAME,
  OUTBOX_REMOTE_ABSENT,
  type OutboxEntry,
  type OutboxReadPort,
  type OutboxStorePort,
  type LocalOutboxStoreDeps,
} from "./services/sync/LocalOutboxStore";
// ExoSync E1 — platform-free space-declaration classification core shared by
// the plugin's collectSyncRepoSpecs and the CLI's exosync-parity collector
// (one parser, no drift), plus the M1/M2 parity validation harness
// (RFC 4e4dc453 Phase E — parallel-run validation).
export {
  ASSET_SPACE_CLASS_UID,
  EXPECTED_HOST_PATH,
  ExpectedHostError,
  GITHUB_HOST,
  PULL_ONLY_LIST_PATH,
  PullOnlyListError,
  SOURCE_PLATFORM_GITHUB_UID,
  SOURCE_PLATFORM_GITLAB_UID,
  SYNC_BRANCH,
  SpaceSetRefusalError,
  SpaceSpecAccumulator,
  applyPullOnlyListText,
  classifySpaceDeclaration,
  isAssetSpaceFrontmatter,
  isFileSpaceFrontmatter,
  parseExpectedHostText,
  parseHostedRepoURL,
  parsePullOnlyList,
  parseStrictGitHubRepoURL,
  readSpacePlatform,
  readSpaceSource,
  sourceHostOf,
  nonGitHubDescriptorReason,
  type PullOnlyListEntry,
  type SourcePlatform,
  type SpaceClassification,
  type SpaceHost,
  type SpacePlatformRead,
  type SpaceSpecCandidate,
} from "./services/sync/spaceSpecCore";
export {
  buildAssetSpaceDescriptor,
  deriveAssetSpaceNamespace,
  readPackOntologyCandidate,
  selectPackAnchorOntology,
  ONTOLOGY_CLASS_UID,
  type AssetSpaceDescriptor,
  type AssetSpaceDescriptorInput,
  type PackAnchorChoice,
  type PackOntologyCandidate,
} from "./services/sync/registerForSync";
export {
  ParityValidator,
  summarizeParityRound,
  type ConservationSnapshot,
  type ParityDiscrepancy,
  type ParityDiscrepancyClass,
  type ParityM1Violation,
  type ParityRoundRecord,
  type ParityRunOptions,
  type ParityValidatorDeps,
  type ReadonlyWatermarkSource,
  type RepoParityReport,
  type RepoParityStatus,
} from "./services/sync/ParityValidator";
export {
  compareAssetSemantics,
  isFormatOnlyDrift,
  type SemanticComparison,
} from "./services/sync/assetSemanticCompare";

// Homoiconic vault-validation engine (RFC f402002b, M1.4): the check-runner,
// registry, its checks (uid-uniqueness / co-location / SHACL / DAG / filename-uid), and the
// warm one-pass reader contract consumed by the `Validate vault` command (M1.5).
export * from "./services/validation";

// Generic Settings Distribution engine (RFC f402002b, M2.1): source-agnostic
// Export/Import of a domain's declared setting keys ↔ `setting__Setting` assets,
// allowlist-by-construction. Pure (I/O injected by the caller).
export * from "./services/settings";

// ── displayName engine (req f17f7c57) ──────────────────────────────────────────
// Lives in core so BOTH the plugin and the CLI compose names through ONE implementation
// (UI/CLI parity #3417). The Obsidian coupling is isolated behind VaultMetadataPort; the
// plugin supplies an Obsidian adapter, the CLI a filesystem one.
export type { VaultMetadataPort } from "./domain/display-name/VaultMetadataPort";
// The ONE definition of what a multi-value exo__PrintedProperty_property means
// (an ordered preference list), shared by both subsystems that compile it (#4050).
export { resolvePreferenceList } from "./domain/display-name/preferenceList";
// The ONE way an authored wikilink becomes a linkpath — alias included (#4041).
export { unwrapLinkTarget } from "./domain/display-name/linkTarget";
// The ONE canon of the ems__Effort_status vocabulary — UID table plus the single
// normaliser its three readers share (#4056).
export {
  EFFORT_STATUS_UID,
  EFFORT_STATUS_BY_UID,
  MANUAL_SELECTION_EXCLUDED_STATUSES,
  normalizeEffortStatus,
} from "./domain/constants/EffortStatusCanon";
export type { DisplayNameSettings } from "./domain/display-name/DisplayNameSettings";
export { DEFAULT_DISPLAY_NAME_SETTINGS } from "./domain/display-name/DisplayNameSettings";
export { PrintNameRuleService } from "./domain/display-name/PrintNameRuleService";
export type {
  ValueEqualityMatcher,
  HostFunctionMatcher,
  DisplayNameMatcher,
  DisplayMatcherHostFunction,
  DisplayMatcherHostFunctionRegistry,
  PrintNameRule,
  ParticipatingRule,
} from "./domain/display-name/PrintNameRuleService";
export { DisplayNameResolver, createDefaultResolver } from "./domain/display-name/DisplayNameResolver";
export type {
  DisplayNameContext,
  DisplayNameProvenance,
  ResolvedDisplayName,
} from "./domain/display-name/DisplayNameResolver";
export {
  DisplayNameTemplateEngine,
  DISPLAY_NAME_PRESETS,
  DEFAULT_DISPLAY_NAME_TEMPLATE,
} from "./domain/display-name/DisplayNameTemplateEngine";
export type { DisplayNamePresetKey } from "./domain/display-name/DisplayNameTemplateEngine";
export { resolveKeyPath, isWikilink } from "./domain/display-name/keyPathResolver";
export type { MetadataResolver } from "./domain/display-name/keyPathResolver";
// The built-in display-matcher host functions (req 5cd9fffe). They live here rather than in the
// plugin so the CLI oracle stops silently skipping the specs that name them — the engine is
// fail-closed, so an unregistered name means such a spec never participates at all.
export {
  isEffortBlocked,
  isEpisodeOngoing,
  localToday,
  createDisplayMatcherHostFunctions,
} from "./domain/display-name/hostFunctions";
