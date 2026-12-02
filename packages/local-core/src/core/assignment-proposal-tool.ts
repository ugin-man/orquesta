const string = { type: 'string', minLength: 1, maxLength: 2000 };
const strings = { type: 'array', items: string };
const nullable = { type: ['string', 'null'], maxLength: 256 };
export const assignmentProposalTool = { type: 'function', name: 'orquesta_assignment_propose',
  description: 'Save the assignment proposal for the host-bound request revision. This registers no specialists and starts no implementation. Use short stable IDs for specialists and steps. Every step must name a proposed specialist; dependencies must be acyclic. Use null for deferred model settings or a new specialist without an existing agent ID.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['summary', 'acceptanceCriteria', 'specialists', 'steps', 'openQuestions'],
    properties: { summary: string, acceptanceCriteria: { ...strings, minItems: 1 }, openQuestions: strings,
      specialists: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
        required: ['id', 'title', 'specialty', 'existingAgentId', 'model', 'effort', 'contextRefs', 'requiredSkills', 'requiredTools'],
        properties: { id: string, title: string, specialty: string, existingAgentId: nullable, model: nullable, effort: nullable,
          contextRefs: strings, requiredSkills: strings, requiredTools: strings } } },
      steps: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
        required: ['id', 'title', 'description', 'specialistId', 'dependsOn'],
        properties: { id: string, title: string, description: string, specialistId: string, dependsOn: strings } } },
    } },
};
