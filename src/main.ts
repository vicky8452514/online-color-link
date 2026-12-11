import './ui/styles/main.css';
import {createTransport} from './network/firebase.transport';
import {RoomService} from './network/room.service';
import {AppController} from './ui/controls';

function bootstrap(): void {
  const root = document.getElementById('app');
  if (!root) {
    throw new Error('Root element #app not found.');
  }
  const transport = createTransport();
  const roomService = new RoomService(transport);
  new AppController(root, roomService);
}

bootstrap();
