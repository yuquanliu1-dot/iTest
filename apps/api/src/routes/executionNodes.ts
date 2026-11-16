import { Router } from 'express';
import { z } from 'zod';
import { assertProjectVisible } from '../services/projectAccess.js';
import {
  createExecutionNode, deleteExecutionNode, executionNodeUsage, getExecutionNode,
  listExecutionNodes, probeExecutionNode, updateExecutionNode,
} from '../services/executionNodes.service.js';

export const executionNodesRoute = Router();

const SaveBody = z.object({
  name: z.string().min(1).max(128),
  /** Relay host (LAN IP keeps Chromium's DevTools Host check happy; DNS names are rejected by the app). */
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  /** Relay auth token: plaintext in, masked out by the service. */
  authToken: z.string().max(500).nullable().optional(),
  enabled: z.boolean().optional(),
});

executionNodesRoute.get('/projects/:projectId/execution-nodes', async (req, res) => {
  await assertProjectVisible(req.params.projectId!, req.user!);
  res.json(await listExecutionNodes(req.params.projectId!));
});

executionNodesRoute.post('/projects/:projectId/execution-nodes', async (req, res) => {
  await assertProjectVisible(req.params.projectId!, req.user!);
  res.json(await createExecutionNode(req.params.projectId!, SaveBody.parse(req.body)));
});

executionNodesRoute.get('/projects/:projectId/execution-nodes/:id', async (req, res) => {
  const { projectId, id } = req.params;
  await assertProjectVisible(projectId!, req.user!);
  const node = await getExecutionNode(id!);
  if (!node || node.projectId !== projectId) {
    res.status(404).json({ error: 'not_found', message: 'execution node not found' });
    return;
  }
  res.json(node);
});

executionNodesRoute.put('/projects/:projectId/execution-nodes/:id', async (req, res) => {
  const { projectId, id } = req.params;
  await assertProjectVisible(projectId!, req.user!);
  const existing = await getExecutionNode(id!);
  if (!existing || existing.projectId !== projectId) {
    res.status(404).json({ error: 'not_found', message: 'execution node not found' });
    return;
  }
  res.json(await updateExecutionNode(id!, SaveBody.parse(req.body)));
});

executionNodesRoute.get('/projects/:projectId/execution-nodes/:id/usage', async (req, res) => {
  const { projectId, id } = req.params;
  await assertProjectVisible(projectId!, req.user!);
  const node = await getExecutionNode(id!);
  if (!node || node.projectId !== projectId) {
    res.status(404).json({ error: 'not_found', message: 'execution node not found' });
    return;
  }
  res.json(await executionNodeUsage(id!));
});

executionNodesRoute.post('/projects/:projectId/execution-nodes/:id/probe', async (req, res) => {
  const { projectId, id } = req.params;
  await assertProjectVisible(projectId!, req.user!);
  const node = await getExecutionNode(id!);
  if (!node || node.projectId !== projectId) {
    res.status(404).json({ error: 'not_found', message: 'execution node not found' });
    return;
  }
  res.json(await probeExecutionNode(id!));
});

executionNodesRoute.delete('/projects/:projectId/execution-nodes/:id', async (req, res) => {
  const { projectId, id } = req.params;
  await assertProjectVisible(projectId!, req.user!);
  const existing = await getExecutionNode(id!);
  if (!existing || existing.projectId !== projectId) {
    res.status(404).json({ error: 'not_found', message: 'execution node not found' });
    return;
  }
  await deleteExecutionNode(id!);
  res.json({ ok: true });
});
