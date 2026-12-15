import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import type { Delivery } from '../../src/modules/tasks/scheduler.js';

// Intercept the exact publication boundary in the real Scheduler entrypoint.
// This fixture is loaded only in a child configured for an isolated DB and queue.
const id = process.env.TEST_SCHEDULER_BARRIER_TASK;
const stage = process.env.TEST_SCHEDULER_BARRIER_STAGE;
if (!process.send || !id || (stage !== 'before' && stage !== 'after')) throw new Error('DELIVERY_BARRIER_REQUIRED');
const original = QueuePublisher.prototype.publish;
QueuePublisher.prototype.publish = async function (delivery: Delivery) {
  if (delivery.task_id !== id) return original.call(this,delivery);
  if (stage === 'after') await original.call(this,delivery);
  process.send!({ stage, delivery });
  await new Promise<void>(()=>{});
};
