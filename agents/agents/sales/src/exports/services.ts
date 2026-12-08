import { shellQuote } from "@agentjam/lib-harness";
import { LeadCommands } from "../leads/commands.js";
import { EXPORT_CSV_FILE, EXPORT_XLSX_FILE } from "../leads/constants.js";
import { emailAddressOf } from "../prospecting/utils.js";
import { SandboxServices } from "../sandbox/services.js";
import { CSV_ARTIFACT, EXPORT_INPUT_FILE, XLSX_ARTIFACT } from "./constants.js";
import type { ExportContext, ExportReport, ExportRequest } from "./types.js";

class Services {
  /**
   * Writes a prospect list as the CSV and XLSX files a CRM imports, with `leads export` in an
   * offline sandbox, and delivers both files to the task.
   *
   * Postcondition: the sandbox is closed and its runtime billed.
   *
   * @param request The prospects, and what the files' Lead Source column says.
   * @param context The task the files are delivered to, which the sandbox's runtime is billed to.
   * @return How many prospects were exported, how many of them have an email address, and the files' names.
   * @throws {Error} If the files couldn't be written.
   */
  public async export(
    { prospects, source }: ExportRequest,
    { task }: ExportContext,
  ): Promise<ExportReport> {
    const workspace = await LeadCommands.open(task.id, []);

    try {
      await SandboxServices.writeFile(
        workspace,
        EXPORT_INPUT_FILE,
        JSON.stringify({ prospects }),
      );

      const { exitCode, output } = await LeadCommands.run(
        workspace,
        `leads export ${EXPORT_INPUT_FILE} --csv ${EXPORT_CSV_FILE} --xlsx ${EXPORT_XLSX_FILE} --source ${shellQuote(source)}`,
        task.signal,
      );

      if (exitCode !== 0)
        throw new Error(`The prospects couldn't be exported: ${output.trim()}`);

      await SandboxServices.deliverFile(
        workspace,
        EXPORT_CSV_FILE,
        CSV_ARTIFACT,
        task,
      );

      await SandboxServices.deliverFile(
        workspace,
        EXPORT_XLSX_FILE,
        XLSX_ARTIFACT,
        task,
      );

      return {
        prospects: prospects.length,
        withEmail: prospects.filter(
          (prospect) => emailAddressOf(prospect) !== undefined,
        ).length,
        files: [CSV_ARTIFACT.name, XLSX_ARTIFACT.name],
      };
    } finally {
      await SandboxServices.close(workspace, task);
    }
  }
}

export const ExportServices = new Services();
