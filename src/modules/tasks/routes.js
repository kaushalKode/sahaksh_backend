import { Router } from 'express';
import { Event, Task, User, UserRole } from '../../models/index.js';
import { hasRole, hasAssignedEventAdminRole, requireAuth } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const tasksRouter = Router();

function canManageEvent(req, eventId) {
  return hasRole(req, 'OWNER') || hasRole(req, 'EVENT_ADMIN', 'EVENT', eventId);
}

async function assertAssignee(userId, eventId) {
  if (!userId) return null;
  const user = await User.findUnique({ where: { id: userId }, select: { id: true, name: true, status: true } });
  if (!user || user.status !== 'ACTIVE') throw new AppError('Active task assignee not found', 404);
  const assignment = await UserRole.findFirst({
    where: { userId, OR: [{ scopeType: 'GLOBAL', role: { code: 'OWNER' } }, { scopeType: 'EVENT', scopeId: eventId, role: { code: 'EVENT_ADMIN' } }] },
  });
  if (!assignment) throw new AppError('Tasks may only be assigned to the Owner or an Event Admin assigned to this event', 422);
  return user;
}

tasksRouter.get('/events/:eventId/tasks', requireAuth, async (req, res, next) => {
  try {
    if (!canManageEvent(req, req.params.eventId)) throw new AppError('Insufficient permission', 403);
    const filter = String(req.query.filter ?? 'all');
    const where = { eventId: req.params.eventId };
    if (!hasRole(req, 'OWNER')) where.assignedTo = req.user.id;
    if (filter === 'mine') where.createdBy = req.user.id;
    if (filter === 'assigned') where.assignedTo = req.user.id;
    if (['NEED_TO_DO', 'DONE', 'CANCELLED'].includes(String(req.query.status).toUpperCase())) where.status = String(req.query.status).toUpperCase();
    res.json(await Task.findMany({ where, include: { creator: { select: { id: true, name: true } }, assignee: { select: { id: true, name: true } } }, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }] }));
  } catch (error) { next(error); }
});

tasksRouter.post('/events/:eventId/tasks', requireAuth, async (req, res, next) => {
  try {
    if (!canManageEvent(req, req.params.eventId)) throw new AppError('Insufficient permission', 403);
    if (!req.body.title || !String(req.body.title).trim()) throw new AppError('Task title is required', 422);
    await Event.findUnique({ where: { id: req.params.eventId } }).then((event) => { if (!event) throw new AppError('Event not found', 404); });
    await assertAssignee(req.body.assignedTo ?? null, req.params.eventId);
    res.status(201).json(await Task.create({ data: {
      eventId: req.params.eventId, createdBy: req.user.id, assignedTo: req.body.assignedTo ?? null,
      title: String(req.body.title).trim(), description: req.body.description ? String(req.body.description).trim() : null,
      dueAt: req.body.dueAt ? new Date(req.body.dueAt) : null,
    }, include: { creator: { select: { id: true, name: true } }, assignee: { select: { id: true, name: true } } } }));
  } catch (error) { next(error); }
});

tasksRouter.patch('/tasks/:taskId', requireAuth, async (req, res, next) => {
  try {
    const task = await Task.findUnique({ where: { id: req.params.taskId } });
    const isOwner = hasRole(req, 'OWNER');
    const isAssignee = task && task.assignedTo === req.user.id && hasAssignedEventAdminRole(req, task.eventId);
    if (!task || (!isOwner && !isAssignee)) throw new AppError('Task not found or inaccessible', 404);
    if (!isOwner && Object.keys(req.body).some((key) => key !== 'status')) throw new AppError('Assignees may only update task status', 403);
    if (req.body.assignedTo !== undefined) await assertAssignee(req.body.assignedTo, task.eventId);
    const status = req.body.status ? String(req.body.status).toUpperCase() : undefined;
    if (status && !['NEED_TO_DO', 'DONE', 'CANCELLED'].includes(status)) throw new AppError('Invalid task status', 422);
    res.json(await Task.update({ where: { id: task.id }, data: {
      ...(req.body.title !== undefined ? { title: String(req.body.title).trim() } : {}),
      ...(req.body.description !== undefined ? { description: req.body.description ? String(req.body.description).trim() : null } : {}),
      ...(req.body.assignedTo !== undefined ? { assignedTo: req.body.assignedTo || null } : {}),
      ...(status ? { status, completedAt: status === 'DONE' ? new Date() : null, cancelledAt: status === 'CANCELLED' ? new Date() : null } : {}),
    }, include: { creator: { select: { id: true, name: true } }, assignee: { select: { id: true, name: true } } } }));
  } catch (error) { next(error); }
});
