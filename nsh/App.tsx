import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { App } from "./AppView";

export { App } from "./AppView";
export { HomePane } from "./AppView";

mount(() => (
  <Window id="main">
    <App />
  </Window>
));
