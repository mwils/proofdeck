import { EVENTS_PATH } from '@proofdeck/shared';
import { EventStreamClient } from './eventStream';

const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${EVENTS_PATH}`;

/**
 * The one connection to the daemon's event stream. It lives in its own
 * module so that hot-reloading a component does not create a second client.
 */
export const stream = new EventStreamClient({ url });
