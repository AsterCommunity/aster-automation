/**
 * The pure core functions, with the configuration-taking ones bound to the
 * AsterDrive example configuration.
 */

import * as core from "../src/automation-core.ts";
import { config } from "./fixture-config.ts";

export const classifyCheckRuns = core.classifyCheckRuns;
export const deadPathPatterns = core.deadPathPatterns;
export const escapeMarkdownCell = core.escapeMarkdownCell;
export const gateConclusion = core.gateConclusion;
export const globToRegex = core.globToRegex;
export const incidentFingerprint = core.incidentFingerprint;
export const parseIncidentState = core.parseIncidentState;
export const expectedWorkflows = (files: readonly string[]): string[] => core.expectedWorkflows(files, config);
export const labelsForFiles = (files: readonly string[]): string[] => core.labelsForFiles(files, config);
export const renderDiagnosticsComment = (input: Parameters<typeof core.renderDiagnosticsComment>[0]): string => core.renderDiagnosticsComment(input, config);
export const renderIncidentBody = (input: core.IncidentBodyInput): string => core.renderIncidentBody(input, config);
