/** @jsxImportSource @opentui/solid */
// OpenCode TUI plugin: confirmed instance controls in the sidebar.
// `open-vox install` copies this file into the OpenCode config directory and rewrites
// the "../src/config" import below to an absolute URL, so it resolves solid and opentui
// from OpenCode's own dependencies (a second copy would break reactivity).
import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import { For, createMemo, createSignal, onCleanup } from "solid-js"
import { KOKORO_VOICES, readConfig, writeConfig } from "../src/config"
import { readUiState, writeUiState } from "../src/ui-state"
import { createRepeatUi, buttonHandlers, canPause, canSetSpeed, deviceLabel, profileToggle, publishAttached, sameView, serviceIcon, speedLabel, statsDetails, statsLines, type SidebarView } from "../src/repeat-ui"

const id = "open-vox"

const label = (voiceId: string) => KOKORO_VOICES.find((v) => v.id === voiceId)?.label ?? voiceId

function Block(props: { api: TuiPluginApi; sessionID: string }) {
  const theme = () => props.api.theme.current
  const [config, setConfig] = createSignal(readConfig())
  // The CLI and other sessions can change the shared voice settings, so keep the block in sync.
  // Pause is not a shared setting: it is per plugin instance and shown from the confirmed status reply.
  const timer = setInterval(() => setConfig(readConfig()), 1000)
  onCleanup(() => clearInterval(timer))

  const session = () => {
    const route = props.api.route.current
    return route.name === "session" && route.params?.sessionID === props.sessionID ? props.sessionID : ""
  }
  // Pause, service and playback preference remain neutral until confirmed by this instance.
  const [view, setView] = createSignal<SidebarView>({ paused: undefined, enabled: undefined, canControl: false, canRepeat: false, canSpeak: false, playbackSpeed: undefined }, { equals: sameView })
  const repeat = createRepeatUi({
    subscribe: (receive) => props.api.event.on("tui.command.execute", (event) => receive(event.properties.command)),
    publish: (command) => publishAttached(props.api.client, props.api.state.path.directory, command),
    onChange: () => setView(repeat.view(session())),
  })
  // Collapse state is presentation only: remembered across restarts and sessions, never sent to the plugin.
  // Defaults: block open, Stats closed.
  const saved = readUiState()
  const [open, setOpenSignal] = createSignal(saved.open)
  const [statsOpen, setStatsOpenSignal] = createSignal(saved.statsOpen)
  const setOpen = (value: boolean) => { setOpenSignal(value); writeUiState({ open: value }) }
  const setStatsOpen = (value: boolean) => { setStatsOpenSignal(value); writeUiState({ statsOpen: value }) }
  const stats = () => statsLines(view().stats)
  const paused = () => view().paused === true
  const icon = () => serviceIcon(view())
  const iconColor = () => ({ on: theme().success, off: theme().error, unknown: theme().textMuted })[icon().tone]
  const toggleService = buttonHandlers(
    () => { void repeat.toggleEnabled(session()) },
    () => !icon().clickable || !serviceIcon(repeat.view(session())).clickable,
  )
  // Runtime chip below the device row: toggles the shared runtime profile through the same control
  // bus as the other buttons (the plugin applies the CLI gate); an unavailable GPU is refused
  // locally with the plugin's reason and nothing is sent.
  const profile = () => profileToggle(view())
  const toggleProfile = buttonHandlers(
    () => {
      const apply = () => {
        void repeat.toggleProfile(session()).then((result) => {
          if (result?.refused) props.api.ui.toast({ variant: "warning", message: result.refused })
        }, () => {})
      }
      if (repeat.view(session()).runtimeProfile === "cuda13") {
        // GPU -> CPU: the plugin unloads the model from VRAM right after the switch, so say so first.
        props.api.ui.dialog.replace(() => (
          <props.api.ui.DialogConfirm
            title="Switch to CPU?"
            message="The narration model will be unloaded from VRAM now, and a narration in progress will be cancelled. The next narration loads it on the CPU. Continue?"
            onConfirm={() => { props.api.ui.dialog.clear(); apply() }}
            onCancel={() => props.api.ui.dialog.clear()}
          />
        ))
        return
      }
      // CPU -> GPU: the model is loaded into VRAM, so ask before taking that memory.
      props.api.ui.dialog.replace(() => (
        <props.api.ui.DialogConfirm
          title="Switch to GPU?"
          message="The narration model will be loaded into VRAM on the next narration and stay there until you switch back to CPU. Continue?"
          onConfirm={() => { props.api.ui.dialog.clear(); apply() }}
          onCancel={() => props.api.ui.dialog.clear()}
        />
      ))
    },
    () => !profile().clickable || !profileToggle(repeat.view(session())).clickable,
    // Acts on mouse-up: this opens a dialog, and the host backdrop closes itself on mouse-up.
    true,
  )
  const repeatTimer = setInterval(() => {
    repeat.refresh(session())
    setView(repeat.view(session()))
  }, 250)
  onCleanup(() => { clearInterval(repeatTimer); repeat.dispose() })

  const chooseVoice = () => {
    props.api.ui.dialog.replace(() => (
      <props.api.ui.DialogSelect
        title="open-vox voice"
        options={KOKORO_VOICES.map((v) => ({
          title: `${v.label}`,
          value: v.id,
          description: `${v.gender}, ${v.accent}`,
          category: v.language === "es" ? "Spanish" : "English",
        }))}
        onSelect={(option) => {
          const voice = KOKORO_VOICES.find((v) => v.id === option.value)
          if (!voice) return
          setConfig(writeConfig({ voices: { [voice.language]: voice.id } }))
          props.api.ui.dialog.clear()
          props.api.ui.toast({
            variant: "success",
            message: `${voice.language === "es" ? "Spanish" : "English"} voice: ${voice.label}`,
          })
        }}
      />
    ))
  }

  const showStatsDetails = () => {
    props.api.ui.dialog.replace(() => (
      <props.api.ui.DialogAlert
        title="Stats details"
        message={statsDetails(repeat.view(session()).stats, repeat.view(session()))}
        onConfirm={() => props.api.ui.dialog.clear()}
      />
    ))
  }

  // `onRelease` buttons act on mouse-up. A button that opens a dialog must do this: the host
  // dialog backdrop dismisses itself on mouse-up, so opening on mouse-down makes the
  // dialog appear under the pointer and be closed by the very same click.
  const button = (text: () => string, onClick: () => void, active?: () => boolean, onRelease = false, disabled = () => false) => (
    <box
      flexGrow={1}
      flexBasis={0}
      height={1}
      flexDirection="row"
      alignItems="center"
      justifyContent="center"
      backgroundColor={disabled() ? theme().background : active?.() ? theme().warning : theme().backgroundElement}
      onMouseDown={buttonHandlers(onClick, disabled, onRelease).onMouseDown}
      onMouseUp={buttonHandlers(onClick, disabled, onRelease).onMouseUp}
    >
      {/* Labels never wrap or shrink: a button is always one clean line. */}
      <text flexShrink={0} wrapMode="none" fg={disabled() ? theme().textMuted : active?.() ? theme().background : theme().text}><b>{text()}</b></text>
    </box>
  )

  return (
    <box flexDirection="column" gap={0}>
      {/* The whole block collapses under its title. The service dot is a separate target so a
          click on it still toggles On/Off instead of collapsing. */}
      <box flexDirection="row" gap={1}>
        <box flexGrow={1} flexDirection="row" onMouseDown={() => setOpen(!open())}>
          <text fg={theme().text} wrapMode="none">
            <b>{open() ? "\u25BE" : "\u25B8"} Open-Vox</b>
            <span style={{ fg: view().enabled === false ? theme().error : paused() ? theme().warning : theme().textMuted }}>
              {view().enabled === false ? " off" : paused() ? " paused" : ""}
            </span>
          </text>
        </box>
        <box flexShrink={0} width={1} onMouseDown={toggleService.onMouseDown}>
          <text fg={iconColor()}>{icon().tone === "unknown" ? "\u25CB" : "\u25CF"}</text>
        </box>
      </box>
      {open() ? (
    <box flexDirection="column" gap={1} marginTop={1}>
      <box flexDirection="column" gap={0}>
      <text fg={theme().textMuted} wrapMode="word">{`ES ${label(config().voices.es)} / EN ${label(config().voices.en)}`}</text>
      </box>
      {/* Controls: one full-width runtime bar, then a 2x2 grid. Rows are separated by a blank
          line so adjacent buttons never merge into one block, at any sidebar width. */}
      <box flexDirection="column" gap={1}>
      <box
        height={1}
        flexDirection="row"
        alignItems="center"
        justifyContent="center"
        onMouseUp={toggleProfile.onMouseUp}
        backgroundColor={profile().clickable ? theme().backgroundElement : theme().background}
      >
        <text flexShrink={0} wrapMode="none" fg={profile().muted ? theme().textMuted : theme().text}>
          <span style={{ fg: theme().textMuted }}>Runtime: </span><b>{profile().label}</b>
        </text>
      </box>
      <box flexDirection="row" gap={1}>
        {button(() => (paused() ? "Resume" : "Pause"), () => { void repeat.togglePause(session()) }, paused, false,
          () => !canPause(view()) || !canPause(repeat.view(session())))}
        {button(() => "Voice", chooseVoice, undefined, true)}
      </box>
      <box flexDirection="row" gap={1}>
        {button(() => view().canRepeat ? "Repeat" : "Speak", () => {
          if (repeat.view(session()).canRepeat) void repeat.repeat(session())
          else void repeat.speak(session())
        }, undefined, false,
          () => !(view().canRepeat || view().canSpeak) || !(repeat.view(session()).canRepeat || repeat.view(session()).canSpeak))}
        {/* The rate button shares the row: four equal slots. It displays only confirmed
            preference, highlights non-1x and stays usable while paused. */}
        {button(() => speedLabel(view().playbackSpeed), () => { void repeat.cycleSpeed(session()) },
          () => view().playbackSpeed !== undefined && view().playbackSpeed !== 1, false,
          () => !canSetSpeed(view()) || !canSetSpeed(repeat.view(session())))}
      </box>
      </box>
      <box flexDirection="column" gap={0}>
        <box flexDirection="row" gap={1}>
          <box flexGrow={1} flexDirection="row" onMouseDown={() => setStatsOpen(!statsOpen())}>
            <text fg={theme().text} wrapMode="none">
              <b>{statsOpen() ? "\u25BE" : "\u25B8"} Stats</b>
              <span style={{ fg: theme().textMuted }}>{statsOpen() ? "" : ` ${stats().summary}`}</span>
            </text>
          </box>
          {/* Opens a dialog, so it acts on mouse-up (see `button`); a separate target from the collapse. */}
          <box flexShrink={0} width={1} onMouseUp={showStatsDetails}>
            <text fg={theme().textMuted} wrapMode="none"><b>?</b></text>
          </box>
        </box>
        {statsOpen() ? (
          <box flexDirection="column" paddingLeft={2}>
            {/* Which device each model runs on is a measurement, so it lives with the timings. */}
            <text fg={theme().textMuted} wrapMode="word">{deviceLabel(view())}</text>
            <For each={stats().rows}>{(row) => <text fg={theme().textMuted}>{row}</text>}</For>
          </box>
        ) : null}
      </box>
    </box>
      ) : null}
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 150,
    slots: {
      sidebar_content(_context, props) {
        return <Block api={api} sessionID={props.session_id} />
      },
    },
  })
}

const plugin = { id, tui }

export default plugin
