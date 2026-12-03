/** Значение умения в API Яндекс Умного дома. Сложный цвет (hsv) сюда не кладём. */
export type AliceValue = boolean | number | string;

export interface AliceCapability {
  type: string;
  /** instance из state или parameters: on, brightness, thermostat, … */
  instance?: string;
  value?: AliceValue;
}

export interface AliceDevice {
  id: string;
  name: string;
  aliases: string[];
  /** Короткий тип без префикса devices.types. */
  type: string;
  room?: string;
  groups: string[];
  capabilities: AliceCapability[];
}

export interface AliceGroup {
  id: string;
  name: string;
  aliases: string[];
  type?: string;
  devices: string[];
  capabilities: AliceCapability[];
}

export interface AliceScenario {
  id: string;
  name: string;
  active: boolean;
}

export interface AliceHome {
  rooms: Array<{ id: string; name: string }>;
  groups: AliceGroup[];
  devices: AliceDevice[];
  scenarios: AliceScenario[];
  households: Array<{ id: string; name: string }>;
}

/** Команда на изменение умения. Формат тела api.iot.yandex.net. */
export interface AliceAction {
  type: string;
  state: { instance: string; value: AliceValue };
}

export interface AliceActionReport {
  id: string;
  type: string;
  instance: string;
  status: string;
  errorCode?: string;
  errorMessage?: string;
}
