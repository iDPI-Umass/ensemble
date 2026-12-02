const UNKNOWN_STATE_PREFIX = 'Unknown state';

export function matchesPattern(pattern, stateName) {
  if (typeof pattern === 'string') {
    return pattern === stateName;
  }

  if (typeof pattern?.test === 'function') {
    return pattern.test(stateName);
  }

  return false;
}

export function findMatchingNode(nodes, stateName) {
  return nodes.find((node) => matchesPattern(node.pattern, stateName));
}

export function isUnknownStateError(error) {
  return error instanceof Error && error.message.startsWith(UNKNOWN_STATE_PREFIX);
}

async function advanceChildNodes({ nodes, state, context }) {
  if (!nodes) {
    return;
  }

  try {
    await executeTurn({ nodes, state, context });
  } catch (error) {
    if (!isUnknownStateError(error)) {
      throw error;
    }
  }
}

export async function executeTurn({ nodes, state, context }) {
  const matchedNode = findMatchingNode(nodes, state.name);

  if (!matchedNode) {
    throw new Error(`${UNKNOWN_STATE_PREFIX} [ ${state.name} ]`);
  }

  if (matchedNode.action) {
    await matchedNode.action(context, state);
  }

  if (matchedNode.result) {
    state.result = await matchedNode.result(context, state);
    return;
  }

  if (matchedNode.next) {
    state.name = await matchedNode.next(context, state);
    await advanceChildNodes({
      nodes: matchedNode.nodes,
      state,
      context,
    });
  }
}

export async function runStateMachine({ nodes, state, context }) {
  while (state.result === undefined) {
    await executeTurn({ nodes, state, context });
  }

  return state.result;
}
