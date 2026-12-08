# Prose patterns to cut

Read what you wrote once more for these. Each has a plainer form that says the same in fewer words.

## Words that carry nothing

- **Openers that announce.** "This pull request aims to", "It's worth noting that", "In order to". Start with the subject and the verb: "Adds a retry to the upload."
- **Emphasis and reassurance.** "Simply", "just", "really", "very", "seamlessly", "robust", "comprehensive". Delete the word, and if the sentence then says too little, add the fact that was missing.
- **Selling.** "Significantly improves", "greatly enhances", "a powerful new". Give the measurement: "Cuts the cold start from 4.1 s to 1.3 s."
- **Hedges in a pile.** "This may potentially help to reduce". Keep one hedge when you're unsure, and say what you're unsure of.
- **Closers.** A last paragraph that repeats the first, or an offer to do more. End when the content ends.

## Shapes that pad

- **A contrast set up to be knocked down.** "This isn't just a refactor, it's a rethink." Say what it is.
- **Threes for rhythm.** "Faster, cleaner and more maintainable" when only the first was measured. List what's true.
- **A question you answer yourself.** "Why does this matter? Because". State the reason.
- **Every paragraph the same.** A bolded lead-in, one sentence, then a bullet list, repeated. Use a list for things that are a list, and sentences for reasoning.
- **Headings over a single line.** A short description needs no sections beyond the ones the template asks for.

## Claims without content

- **Vague sums.** "Various fixes", "several improvements", "some edge cases". Name them, or give the count and the place.
- **Hidden actors.** "The value is validated" leaves out who validates it. "The handler validates the value before it saves" can be checked.
- **Motives instead of facts.** "To ensure reliability" says nothing a reader can verify. "So a dropped connection retries twice before the job fails" does.
- **Feelings about the code.** "Elegant", "clean", "nice". Describe what it does.

## In code comments

- A comment that repeats the line below it goes. One that explains why the line has to be that way stays.
- Don't leave the story of your work in the code: "now uses", "changed to", "as requested", "fixed the bug where". That belongs in the commit message.
- Don't address the reader or the reviewer.
