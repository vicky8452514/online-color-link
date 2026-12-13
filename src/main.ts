import './ui/styles/main.css';
import {BotRoomTransport} from './network/bot.transport';
import {createTransport} from './network/firebase.transport';
import {MatchmakingService} from './network/matchmaking.service';
import {RoomService} from './network/room.service';
import {AppController} from './ui/controls';

function bootstrap(): void {
  const root = document.getElementById('app');
  if (!root) {
    throw new Error('Root element #app not found.');
  }
  // Online rooms pass straight through; single-player rooms stay on this device.
  const transport = new BotRoomTransport(createTransport());
  const roomService = new RoomService(transport);
  new AppController(root, roomService, new MatchmakingService(transport, roomService));
}

bootstrap();
