import Graph from 'graphology';
import { KnowledgeGraph, NodeLabel } from '../core/graph/types';
import { NODE_COLORS, NODE_SIZES, getCommunityColor } from './constants';

export interface SigmaNodeAttributes {
  x: number;
  y: number;
  size: number;
  color: string;
  label: string;
  nodeType: NodeLabel;
  filePath: string;
  startLine?: number;
  endLine?: number;
  hidden?: boolean;
  zIndex?: number;
  highlighted?: boolean;
  mass?: number; // ForceAtlas2 mass - higher = more repulsion
  community?: number; // Community index from Leiden algorithm
  communityColor?: string; // Color assigned by community
}

export interface SigmaEdgeAttributes {
  size: number;
  color: string;
  relationType: string;
  type?: string;
  curvature?: number;
  zIndex?: number;
}

const STRUCTURAL_TYPES = new Set<NodeLabel>(['Project', 'Package', 'Module', 'Folder', 'Namespace']);
const COMMUNITY_COLORED_TYPES = new Set<NodeLabel>([
  'Function',
  'Method',
  'Constructor',
  'Class',
  'Struct',
  'Interface',
  'Trait',
  'Impl',
  'Record',
  'Enum',
  'Type',
  'TypeAlias',
  'Typedef',
  'Property',
  'Variable',
  'Const',
  'Static',
  'Import',
  'Macro',
  'Template',
]);

const hashString = (value: string): number => {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

const fractionFromString = (value: string): number => hashString(value) / 0xffffffff;

const polarOffset = (radius: number, angle: number) => ({
  x: radius * Math.cos(angle),
  y: radius * Math.sin(angle),
});

const getCommunityLaneRadius = (label: NodeLabel): number => {
  switch (label) {
    case 'File':
      return 18;
    case 'Import':
      return 26;
    case 'Class':
    case 'Struct':
    case 'Interface':
    case 'Trait':
    case 'Impl':
    case 'Record':
      return 34;
    case 'Function':
    case 'Method':
    case 'Constructor':
      return 44;
    case 'Property':
    case 'Variable':
    case 'Const':
    case 'Static':
      return 54;
    case 'Enum':
    case 'Type':
    case 'TypeAlias':
    case 'Typedef':
    case 'Template':
    case 'Macro':
      return 62;
    default:
      return 50;
  }
};

const getChildRadius = (parentType: NodeLabel | undefined, childType: NodeLabel, nodeCount: number): number => {
  const densityScale = nodeCount > 5000 ? 1.35 : nodeCount > 1000 ? 1.2 : 1;

  if (parentType === 'Folder' || parentType === 'Module' || parentType === 'Package' || parentType === 'Namespace') {
    if (childType === 'File') return 26 * densityScale;
    return 34 * densityScale;
  }

  if (parentType === 'File') {
    switch (childType) {
      case 'Import':
        return 18 * densityScale;
      case 'Class':
      case 'Struct':
      case 'Interface':
      case 'Trait':
      case 'Impl':
      case 'Record':
        return 28 * densityScale;
      case 'Function':
      case 'Method':
      case 'Constructor':
        return 36 * densityScale;
      case 'Enum':
      case 'Type':
      case 'TypeAlias':
      case 'Typedef':
      case 'Template':
      case 'Macro':
        return 42 * densityScale;
      case 'Property':
      case 'Variable':
      case 'Const':
      case 'Static':
        return 48 * densityScale;
      default:
        return 34 * densityScale;
    }
  }

  switch (childType) {
    case 'Method':
    case 'Constructor':
      return 18 * densityScale;
    case 'Property':
    case 'Variable':
    case 'Const':
    case 'Static':
      return 22 * densityScale;
    default:
      return 26 * densityScale;
  }
};

/**
 * Get node size scaled for graph density
 * Uses lower minimums to maintain hierarchy visibility even in huge graphs
 */
const getScaledNodeSize = (baseSize: number, nodeCount: number): number => {
  // Scale factor decreases as graph gets larger
  // But a minimum is used that preserves relative differences
  if (nodeCount > 50000) return Math.max(1, baseSize * 0.4);
  if (nodeCount > 20000) return Math.max(1.5, baseSize * 0.5);
  if (nodeCount > 5000) return Math.max(2, baseSize * 0.65);
  if (nodeCount > 1000) return Math.max(2.5, baseSize * 0.8);
  return baseSize;
};

/**
 * Get mass for node type - higher mass = more repulsion in ForceAtlas2
 * Folders get MUCH higher mass so they spread out and pull their files with them
 */
const getNodeMass = (nodeType: NodeLabel, nodeCount: number): number => {
  // Scale mass based on graph size
  const baseMassMultiplier = nodeCount > 5000 ? 2 : nodeCount > 1000 ? 1.5 : 1;
  
  switch (nodeType) {
    case 'Project':
      return 50 * baseMassMultiplier;  // Heaviest - anchors everything
    case 'Package':
      return 30 * baseMassMultiplier;  // Very heavy
    case 'Module':
      return 20 * baseMassMultiplier;  // Heavy
    case 'Folder':
      return 15 * baseMassMultiplier;  // Heavy - blasts folders apart!
    case 'File':
      return 3 * baseMassMultiplier;   // Medium - follows folders
    case 'Class':
    case 'Interface':
      return 5 * baseMassMultiplier;   // Medium-heavy
    case 'Function':
    case 'Method':
      return 2 * baseMassMultiplier;   // Light
    default:
      return 1;  // Default mass
  }
};

/**
 * Converts the KnowledgeGraph to a graphology Graph for Sigma.js
 * Folders are positioned in a wide spread, children positioned NEAR their parents
 * 
 * @param knowledgeGraph - The knowledge graph to convert
 * @param communityMemberships - Optional map of nodeId -> communityIndex for community coloring
 */
export const knowledgeGraphToGraphology = (
  knowledgeGraph: KnowledgeGraph,
  communityMemberships?: Map<string, number>
): Graph<SigmaNodeAttributes, SigmaEdgeAttributes> => {
  const graph = new Graph<SigmaNodeAttributes, SigmaEdgeAttributes>({ multi: true });
  const nodeCount = knowledgeGraph.nodes.length;
  
  // Build parent-child map from hierarchy relationships
  // CONTAINS: Folder -> File
  // DEFINES: File -> Function/Class/Interface/Method/Import
  // parent -> children
  const parentToChildren = new Map<string, string[]>();
  // child -> parent
  const childToParent = new Map<string, string>();
  
  const hierarchyRelations = new Set(['CONTAINS', 'DEFINES']);
  
  knowledgeGraph.relationships.forEach(rel => {
    // These relationships represent parent-child hierarchy for positioning
    if (hierarchyRelations.has(rel.type)) {
      // source CONTAINS/DEFINES target, so source is parent
      if (!parentToChildren.has(rel.sourceId)) {
        parentToChildren.set(rel.sourceId, []);
      }
      parentToChildren.get(rel.sourceId)!.push(rel.targetId);
      childToParent.set(rel.targetId, rel.sourceId);
    }
  });
  
  // Create node lookup
  const nodeMap = new Map(knowledgeGraph.nodes.map(n => [n.id, n]));
  
  // Separate structural nodes (folders, packages) from content nodes
  const structuralNodes = knowledgeGraph.nodes.filter(n => STRUCTURAL_TYPES.has(n.label));
  
  // Much wider spread for structural nodes - this is the key!
  const structuralSpread = Math.sqrt(nodeCount) * 40;
  // Small jitter for children around their parent
  const childJitter = Math.sqrt(nodeCount) * 3;

  // === CLUSTER-BASED POSITIONING ===
  // Calculate cluster centers - each cluster gets a region of the graph
  const clusterCenters = new Map<number, { x: number; y: number }>();
  if (communityMemberships && communityMemberships.size > 0) {
    // Find unique community IDs
    const communities = new Set(communityMemberships.values());
    const communityCount = communities.size;
    const clusterSpread = structuralSpread * 0.8; // Clusters spread across 80% of graph
    
    // Position cluster centers using golden angle for even distribution
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    let idx = 0;
    communities.forEach(communityId => {
      const angle = idx * goldenAngle;
      const radius = clusterSpread * Math.sqrt((idx + 1) / communityCount);
      clusterCenters.set(communityId, {
        x: radius * Math.cos(angle),
        y: radius * Math.sin(angle),
      });
      idx++;
    });
  }
  // Jitter within cluster (tighter than childJitter)
  const clusterJitter = Math.sqrt(nodeCount) * 1.5;

  // Store positions for parent lookup
  const nodePositions = new Map<string, { x: number; y: number }>();

  // Position structural nodes (folders, etc.) in a wide radial pattern FIRST
  structuralNodes.forEach((node, index) => {
    // Use golden angle for even distribution
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    const angle = index * goldenAngle;
    const radius = structuralSpread * Math.sqrt((index + 1) / Math.max(structuralNodes.length, 1));
    
    // Deterministic jitter keeps the layout stable between reloads
    const jitter = structuralSpread * 0.12;
    const jitterAngle = fractionFromString(`${node.id}:angle`) * Math.PI * 2;
    const jitterRadius = (fractionFromString(`${node.id}:radius`) - 0.5) * jitter;
    const base = polarOffset(radius, angle);
    const jitterVector = polarOffset(jitterRadius, jitterAngle);
    const x = base.x + jitterVector.x;
    const y = base.y + jitterVector.y;
    
    nodePositions.set(node.id, { x, y });
    
    const baseSize = NODE_SIZES[node.label] || 8;
    const scaledSize = getScaledNodeSize(baseSize, nodeCount);
    
    // Structural nodes keep their type-based color
    graph.addNode(node.id, {
      x,
      y,
      size: scaledSize,
      color: NODE_COLORS[node.label] || '#9ca3af',
      label: node.properties.name,
      nodeType: node.label,
      filePath: node.properties.filePath,
      startLine: node.properties.startLine,
      endLine: node.properties.endLine,
      hidden: false,
      mass: getNodeMass(node.label, nodeCount),
    });
  });

  // Process remaining nodes in HIERARCHY ORDER (parents before children)
  // Use BFS starting from structural nodes to ensure parents are positioned first
  const addNodeWithPosition = (nodeId: string) => {
    if (graph.hasNode(nodeId)) return;
    
    const node = nodeMap.get(nodeId);
    if (!node) return;
    
    let x: number, y: number;
    
    const communityIndex = communityMemberships?.get(nodeId);
    const clusterCenter = communityIndex !== undefined ? clusterCenters.get(communityIndex) : null;
    const parentId = childToParent.get(nodeId);
    const parentNode = parentId ? nodeMap.get(parentId) : null;
    const parentPos = parentId ? nodePositions.get(parentId) : null;

    if (parentId && parentPos && parentNode) {
      const siblings = (parentToChildren.get(parentId) || []).filter(id => nodeMap.has(id));
      const sameTypeSiblings = siblings.filter(id => nodeMap.get(id)?.label === node.label);
      const siblingIndex = Math.max(0, siblings.indexOf(nodeId));
      const typeIndex = Math.max(0, sameTypeSiblings.indexOf(nodeId));
      const siblingCount = Math.max(1, siblings.length);
      const typeCount = Math.max(1, sameTypeSiblings.length);
      const radiusBase = getChildRadius(parentNode.label, node.label, nodeCount);
      const radiusBand = Math.floor(typeIndex / 12) * 10;
      const angleSeed = fractionFromString(`${parentId}:${node.label}`) * Math.PI * 2;
      const typeAngle = (Math.PI * 2 * (typeIndex % 12)) / Math.min(typeCount, 12);
      const siblingTwist = ((siblingIndex / siblingCount) - 0.5) * 0.5;
      const jitterAngle = fractionFromString(`${nodeId}:child-angle`) * Math.PI * 2;
      const jitterRadius = (fractionFromString(`${nodeId}:child-radius`) - 0.5) * childJitter * 0.4;
      const base = polarOffset(radiusBase + radiusBand, angleSeed + typeAngle + siblingTwist);
      const jitterVector = polarOffset(jitterRadius, jitterAngle);
      x = parentPos.x + base.x + jitterVector.x;
      y = parentPos.y + base.y + jitterVector.y;
    } else if (clusterCenter && COMMUNITY_COLORED_TYPES.has(node.label)) {
      const lane = getCommunityLaneRadius(node.label);
      const angle = fractionFromString(`${nodeId}:cluster-angle`) * Math.PI * 2;
      const radius = lane + fractionFromString(`${nodeId}:cluster-radius`) * clusterJitter;
      const offset = polarOffset(radius, angle);
      x = clusterCenter.x + offset.x;
      y = clusterCenter.y + offset.y;
    } else {
      const angle = fractionFromString(`${nodeId}:orphan-angle`) * Math.PI * 2;
      const radius = structuralSpread * 0.15 + fractionFromString(`${nodeId}:orphan-radius`) * structuralSpread * 0.2;
      const offset = polarOffset(radius, angle);
      x = offset.x;
      y = offset.y;
    }
    
    nodePositions.set(nodeId, { x, y });
    
    const baseSize = NODE_SIZES[node.label] || 8;
    const scaledSize = getScaledNodeSize(baseSize, nodeCount);
    
    // Check if this node has a community assignment (reuse communityIndex from above)
    const hasCommunity = communityIndex !== undefined;
    
    // Symbol nodes get colored by community if available
    const usesCommunityColor = hasCommunity && COMMUNITY_COLORED_TYPES.has(node.label);
    const nodeColor = usesCommunityColor 
      ? getCommunityColor(communityIndex!)
      : NODE_COLORS[node.label] || '#9ca3af';
    
    graph.addNode(nodeId, {
      x,
      y,
      size: scaledSize,
      color: nodeColor,
      label: node.properties.name,
      nodeType: node.label,
      filePath: node.properties.filePath,
      startLine: node.properties.startLine,
      endLine: node.properties.endLine,
      hidden: false,
      mass: getNodeMass(node.label, nodeCount),
      community: communityIndex,
      communityColor: hasCommunity ? getCommunityColor(communityIndex!) : undefined,
    });
  };
  
  // BFS from structural nodes - this ensures parent is ALWAYS positioned before child
  const queue: string[] = [...structuralNodes.map(n => n.id)];
  const visited = new Set<string>(queue);
  
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    
    // Get children of current node and add them
    const children = parentToChildren.get(currentId) || [];
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId);
        addNodeWithPosition(childId);
        queue.push(childId); // Add to queue so its children are processed too
      }
    }
  }
  
  // Add any orphan nodes that weren't reached (no parent relationship)
  knowledgeGraph.nodes.forEach((node) => {
    if (!graph.hasNode(node.id)) {
      addNodeWithPosition(node.id);
    }
  });

  // Add edges with distinct colors per relationship type
  const edgeBaseSize = nodeCount > 20000 ? 0.4 : nodeCount > 5000 ? 0.6 : 1.0;
  
  // Edge styles - each relationship type has a DISTINCT color for clarity
  // Using varied hues so relationships are easily distinguishable
  const EDGE_STYLES: Record<string, { color: string; sizeMultiplier: number }> = {
    // STRUCTURAL - Greens (folder/file hierarchy)
    CONTAINS: { color: '#2d5a3d', sizeMultiplier: 0.4 },    // Forest green - folder contains
    
    // DEFINITIONS - Cyan/Teal (code definitions)
    DEFINES: { color: '#0e7490', sizeMultiplier: 0.5 },     // Cyan - file defines function/class
    
    // DEPENDENCIES - Blue (imports between files)  
    IMPORTS: { color: '#1d4ed8', sizeMultiplier: 0.6 },     // Blue - file imports file
    
    // FUNCTION FLOW - Purple (call graph)
    CALLS: { color: '#7c3aed', sizeMultiplier: 0.8 },       // Violet - function calls
    
    // TYPE RELATIONSHIPS - Warm colors (OOP)
    EXTENDS: { color: '#c2410c', sizeMultiplier: 1.0 },     // Orange - extension
    IMPLEMENTS: { color: '#be185d', sizeMultiplier: 0.9 },  // Pink - interface implementation
  };
  
  knowledgeGraph.relationships.forEach((rel) => {
    if (graph.hasNode(rel.sourceId) && graph.hasNode(rel.targetId)) {
      if (!graph.hasEdge(rel.id)) {
        const style = EDGE_STYLES[rel.type] || { color: '#4a4a5a', sizeMultiplier: 0.5 };
        const curvature = 0.12 + (fractionFromString(`${rel.id}:curve`) * 0.08);
        
        graph.addEdgeWithKey(rel.id, rel.sourceId, rel.targetId, {
          size: edgeBaseSize * style.sizeMultiplier,
          color: style.color,
          relationType: rel.type,
          type: 'curved',
          curvature: curvature,
        });
      }
    }
  });

  return graph;
};

/**
 * Filter nodes by visibility - sets hidden attribute
 */
export const filterGraphByLabels = (
  graph: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  visibleLabels: NodeLabel[]
): void => {
  graph.forEachNode((nodeId, attributes) => {
    const isVisible = visibleLabels.includes(attributes.nodeType);
    graph.setNodeAttribute(nodeId, 'hidden', !isVisible);
  });
};

/**
 * Get all nodes within N hops of a starting node
 */
export const getNodesWithinHops = (
  graph: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  startNodeId: string,
  maxHops: number
): Set<string> => {
  const visited = new Set<string>();
  const queue: { nodeId: string; depth: number }[] = [{ nodeId: startNodeId, depth: 0 }];
  
  while (queue.length > 0) {
    const { nodeId, depth } = queue.shift()!;
    
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    
    if (depth < maxHops) {
      graph.forEachNeighbor(nodeId, (neighborId) => {
        if (!visited.has(neighborId)) {
          queue.push({ nodeId: neighborId, depth: depth + 1 });
        }
      });
    }
  }
  
  return visited;
};

/**
 * Filter nodes by depth from selected node
 */
export const filterGraphByDepth = (
  graph: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>,
  selectedNodeId: string | null,
  maxHops: number | null,
  visibleLabels: NodeLabel[]
): void => {
  if (maxHops === null) {
    filterGraphByLabels(graph, visibleLabels);
    return;
  }
  
  if (selectedNodeId === null || !graph.hasNode(selectedNodeId)) {
    filterGraphByLabels(graph, visibleLabels);
    return;
  }
  
  const nodesInRange = getNodesWithinHops(graph, selectedNodeId, maxHops);
  
  graph.forEachNode((nodeId, attributes) => {
    const isLabelVisible = visibleLabels.includes(attributes.nodeType);
    const isInRange = nodesInRange.has(nodeId);
    graph.setNodeAttribute(nodeId, 'hidden', !isLabelVisible || !isInRange);
  });
};
