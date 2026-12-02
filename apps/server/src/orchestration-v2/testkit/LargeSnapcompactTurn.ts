import { TurnItemId } from "@t3tools/contracts";
import { renderRescueFrames } from "@t3tools/provider-core/server/rescueFrames";

export async function buildLargeSnapcompactTurn() {
  const user = "Preserve every dense token.";
  const itemId = TurnItemId.make("dense-turn");
  const alphabet = "@Q8BMR5W#ADEGHNOg$069bd23PSUy4ZaempqKh%&CFIVXJfk";
  let state = 0x5eed_cafe;
  const lines = Array.from({ length: 377 }, () =>
    Array.from({ length: 133 }, () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return alphabet[(state >>> 16) % alphabet.length];
    }).join(""),
  );
  // Four frames have room for 380 rows, including the two role labels and user goal.
  for (const rowCount of [374, lines.length]) {
    const assistant = lines.slice(0, rowCount).join("\n");
    const text = `User\n${user}\nAssistant\n${assistant}`;
    const rendered = await renderRescueFrames({ records: [{ itemId, text }] });
    if (rendered.status !== "rendered")
      throw new Error(`Fixture render failed: ${rendered.reason}`);
    const payloadFloor =
      rendered.manifest.totalBase64Bytes + Buffer.byteLength(JSON.stringify(assistant));
    if (payloadFloor > 1_048_576) return { user, assistant };
  }
  throw new Error("Could not build a Snapcompact fixture above 1 MiB.");
}
