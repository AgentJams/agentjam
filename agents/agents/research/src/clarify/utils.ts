export const clarifiedBrief = (
  brief: string,
  question: string,
  answer: string,
  date: Date,
) =>
  `${brief.trimEnd()}\n\n## Clarification, ${date.toISOString().slice(0, 10)}\n\nAsked: ${question.trim()}\n\nAnswered: ${answer.trim()}\n`;

export const clarification = (question: string, answer: string) =>
  `Before starting, the requester was asked: ${question.trim()}\n\nThe requester answered: ${answer.trim()}`;
