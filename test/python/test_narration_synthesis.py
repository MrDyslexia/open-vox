"""Mocked G2P/model tests; these do not prove acoustic fidelity or live LID."""
import copy
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch
from test_narration_plan import plan_for
from narration_resolver import resolve_plan
from narration_synthesis import (BLOCK_PAUSE_SECONDS, CLAUSE_PAUSE_SECONDS, SENTENCE_PAUSE_SECONDS, STYLE_PROSODY_OFFSET,
                                 blend_tone_style, load_plan, split_for_pauses,
                                 local_lid_directory, prepare_chunks, synthesize_envelope)
from narration_lid import REVISION

# Measured runtime rank of a Kokoro style tensor; the docs imply 2D and are wrong for this build.
STYLE_SHAPE = (510, 1, 256)


def style_array(start, shape=STYLE_SHAPE):
    """Deterministic float32 style tensor with distinct values per element."""
    import numpy as np
    size = int(np.prod(shape))
    return (np.arange(start, start + size, dtype=np.float32) / 1000.0).reshape(shape)


class StyleModel:
    """Records every style read and the exact array handed to `create`."""
    tokenizer = type('Tokenizer', (), {'vocab': {'a': 1, ' ': 2}})()

    def __init__(self, styles):
        self.styles = styles
        self.reads = []
        self.styles_used = []

    def get_voice_style(self, voice):
        self.reads.append(voice)
        return self.styles[voice]

    def create(self, text, **kwargs):
        import numpy as np
        self.styles_used.append(kwargs['voice'])
        return np.ones(10, dtype=np.float32), 24000


class SynthesisTests(unittest.TestCase):
    def test_short_mixed_paragraph_uses_one_raw_model_inference(self):
        import numpy as np
        envelope = resolve_plan(plan_for('Hola local, Open editor y seguimos.'))
        g2p_calls, model_calls, style_reads = [], [], []
        style = object()
        def g2p(text, language):
            g2p_calls.append((text, language))
            return 'a'
        def create(text, **kwargs):
            model_calls.append((text, kwargs))
            return np.ones(10, dtype=np.float32), 24000
        model = type('Model', (), {
            'tokenizer': type('Tokenizer', (), {'vocab': {'a': 1, ' ': 2}})(),
            'get_voice_style': lambda self, voice: style_reads.append(voice) or style,
            'create': lambda self, text, **kwargs: create(text, **kwargs),
        })()
        with patch('soundfile.write'):
            result = synthesize_envelope(envelope, model, 'em_alex', 1, 'mock-only.wav', g2p)
        self.assertEqual([language for _, language in g2p_calls], ['es', 'en', 'es'])
        self.assertEqual(len(model_calls), 1)
        self.assertEqual(model_calls[0][0], 'a a a')
        self.assertTrue(model_calls[0][1]['is_phonemes'])
        self.assertIs(model_calls[0][1]['voice'], style)
        self.assertEqual(style_reads, ['em_alex'])
        self.assertEqual(len(result['chunks']), 1)
        self.assertEqual([r['runIndex'] for r in result['chunks'][0]['runs']], [0, 1, 2])

    def test_packing_counts_boundary_space_at_exact_510_and_511(self):
        envelope = resolve_plan(plan_for('Hola Open editor local'))
        for sizes, expected_count in [([250, 257, 0], 1), ([250, 258, 0], 2)]:
            # Keep the ES tail within the third run's raw output: total 510 or 511.
            outputs = iter(['a' * sizes[0], 'a' * sizes[1], '.'])
            chunks = prepare_chunks(envelope, lambda t, l: next(outputs), {'a': 1, ' ': 2, '.': 3})
            self.assertEqual(len(chunks), expected_count)
            self.assertTrue(all(len(c['phonemes']) <= 510 for c in chunks))
            if expected_count == 1:
                self.assertEqual(len(chunks[0]['phonemes']), 510)
            else:
                self.assertEqual([len(c['phonemes']) for c in chunks], [509, 1])
            self.assertEqual(''.join(c['text'] for c in chunks), 'Hola Open editor local')

    def test_packed_raw_adaptation_ranges_preserve_each_run(self):
        envelope = resolve_plan(plan_for('Hola Open editor local'))
        outputs = iter(['«a»', 'a', '«a»'])
        chunks = prepare_chunks(envelope, lambda t, l: next(outputs), {'a': 1, ' ': 2, '"': 3})
        self.assertEqual(len(chunks), 1)
        chunk = chunks[0]
        self.assertEqual(chunk['rawPhonemes'], '«a» a «a»')
        self.assertEqual(chunk['phonemes'], '"a" a "a"')
        self.assertEqual([(m['index'], m['rawIndex'], m['from']) for m in chunk['mappings']],
                         [(0, 0, '«'), (2, 2, '»'), (6, 6, '«'), (8, 8, '»')])
        for run, start, end in zip(chunk['runs'], [0, 4, 6], [3, 5, 9]):
            self.assertEqual(run['phonemeRange'], {'start': start, 'end': end})
            self.assertEqual(chunk['phonemes'][start:end], run['phonemes'])
            self.assertEqual(chunk['rawPhonemes'][start:end], run['rawPhonemes'])
            self.assertEqual(run['blockIndex'], 0)
            self.assertTrue(run['units'])

    def test_packing_does_not_invent_space_without_source_whitespace(self):
        envelope = resolve_plan(plan_for('Hola,Open editor,local'))
        chunks = prepare_chunks(envelope, lambda t, l: 'a', {'a': 1})
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0]['phonemes'], 'aaa')
        self.assertEqual([r['language'] for r in chunks[0]['runs']], ['es', 'en', 'es'])

    def test_packing_does_not_duplicate_existing_raw_boundary_space(self):
        envelope = resolve_plan(plan_for('Hola Open editor local'))
        outputs = iter(['a ', 'a ', 'a'])
        chunks = prepare_chunks(envelope, lambda t, l: next(outputs), {'a': 1, ' ': 2})
        self.assertEqual(chunks[0]['phonemes'], 'a a a')
        self.assertEqual([r['separatorBefore'] for r in chunks[0]['runs']], ['', '', ''])

    def test_mixed_runs_pack_within_blocks_but_preserve_structural_pause(self):
        text = 'Hola local, Open editor y seguimos.'
        plan = plan_for(text + '\n\n' + text)
        left = copy.deepcopy(plan['blocks'][0])
        right = copy.deepcopy(left)
        for block, start in [(left, 0), (right, len(text) + 2)]:
            block['source'] = {'start': start, 'end': start + len(text)}
            block['segments'][0].update(text=text, source=block['source'].copy())
        plan['blocks'] = [left, right]
        plan['narrationLength'] = len(text) * 2 + 1
        chunks = prepare_chunks(resolve_plan(plan), lambda t, l: 'a', {'a': 1, ' ': 2})
        self.assertEqual(len(chunks), 2)
        self.assertEqual([c['blockIndex'] for c in chunks], [0, 1])
        self.assertEqual([c['phonemes'] for c in chunks], ['a a a', 'a a a'])
        self.assertEqual([c['pauseBefore'] for c in chunks], [0.0, BLOCK_PAUSE_SECONDS])
        self.assertEqual([[r['runIndex'] for r in c['runs']] for c in chunks], [[0, 1, 2], [0, 1, 2]])

    def test_installed_tokenizer_actual_510_boundary_without_model_inference(self):
        from kokoro_onnx.tokenizer import Tokenizer
        tokenizer = Tokenizer.__new__(Tokenizer)
        tokenizer.vocab = {'a': 1}
        self.assertEqual(len(tokenizer.tokenize('a' * 510)), 510)
        with self.assertRaises(ValueError):
            tokenizer.tokenize('a' * 511)

    def test_helper_failure_is_generic_and_never_echoes_prose(self):
        import kokoro_say
        args = ['kokoro_say.py', '--model', 'mock-model', '--voices', 'mock-voices', '--voice', 'em_alex',
                '--lang', 'es', '--out', 'mock-only.wav', '--plan-json']
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, 'argv', args), patch.object(sys, 'stdin', io.StringIO(json.dumps(plan_for('synthetic')))), \
                patch.object(sys, 'stdout', stdout), patch.object(sys, 'stderr', stderr), \
                patch.object(kokoro_say, 'Kokoro', side_effect=ValueError('do not echo this prose')):
            self.assertEqual(kokoro_say.main(), 2)
        self.assertEqual(stdout.getvalue(), '')
        self.assertEqual(stderr.getvalue(), 'Narration synthesis failed\n')

    def test_failed_final_write_removes_candidate(self):
        import numpy as np
        model = type('Model', (), {
            'tokenizer': type('Tokenizer', (), {'vocab': {'a': 1}})(),
            'get_voice_style': lambda self, voice: object(),
            'create': lambda self, text, **kwargs: (np.ones(10, dtype=np.float32), 24000),
        })()
        with patch('soundfile.write', side_effect=OSError('mock disk failure')), \
                patch('narration_synthesis.os.unlink') as unlink, self.assertRaises(OSError):
            synthesize_envelope(resolve_plan(plan_for('local')), model, 'em_alex', 1, 'mock-only.wav', lambda t, l: 'a')
        unlink.assert_called_once_with('mock-only.wav')

    def test_strict_single_plan_loader_and_reusable_local_revision_path(self):
        plan = plan_for('😀 é API')
        self.assertEqual(load_plan(io.StringIO(json.dumps(plan))), plan)
        for text in [json.dumps(plan) + '{}', '{"schemaVersion":1,"schemaVersion":1}', '{"a":NaN}']:
            with self.subTest(text=text[:20]), self.assertRaises(ValueError):
                load_plan(io.StringIO(text))
        self.assertEqual(local_lid_directory('R'), Path('R') / 'lid' / 'codeswitch-spaeng-lid-lince' / REVISION)

    def test_model_reused_fixed_voice_one_inference_per_chunk_pcm16_and_no_partial_commit(self):
        import numpy as np
        text = ('word ' * 300).rstrip()
        envelope = resolve_plan(plan_for(text))
        class Model:
            tokenizer = type('Tokenizer', (), {'vocab': {c: 1 for c in 'word '}})()
            def __init__(self):
                self.style_reads = 0
                self.calls = []
                self.style = object()
                self.fail_after = None
            def get_voice_style(self, voice):
                self.style_reads += 1
                self.asserted_voice = voice
                return self.style
            def create(self, text, **kwargs):
                self.calls.append((text, kwargs))
                if self.fail_after == len(self.calls):
                    raise ValueError('mock model failure')
                return np.ones(100, dtype=np.float32) * 0.1, 24000
        model = Model()
        with patch('soundfile.write') as write:
            result = synthesize_envelope(envelope, model, 'em_alex', 1.2, 'mock-only.wav', lambda t, l: t)
            self.assertGreater(len(result['chunks']), 1)
            self.assertEqual(model.style_reads, 1)
            self.assertEqual(len(model.calls), len(result['chunks']))
            for text, kwargs in model.calls:
                self.assertLessEqual(len(text), 510)
                self.assertIs(kwargs['voice'], model.style)
                self.assertTrue(kwargs['is_phonemes'])
                self.assertEqual((kwargs['sentence_pause'], kwargs['clause_pause']), (0.0, 0.0))
            write.assert_called_once()
            self.assertEqual(write.call_args.kwargs, {'subtype': 'PCM_16', 'format': 'WAV'})
        model = Model()
        model.fail_after = 2
        with patch('soundfile.write') as write, self.assertRaises(ValueError):
            synthesize_envelope(envelope, model, 'em_alex', 1, 'mock-only.wav', lambda t, l: t)
        write.assert_not_called()

    def test_structural_boundary_pause_is_explicit_without_model_sentence_pause(self):
        plan = plan_for('local\n\nlocal')
        left = copy.deepcopy(plan['blocks'][0])
        right = copy.deepcopy(left)
        for block, a, b in [(left, 0, 5), (right, 7, 12)]:
            block['source'] = {'start': a, 'end': b}
            block['segments'][0].update(text='local', source=block['source'].copy())
        plan['blocks'] = [left, right]
        plan['narrationLength'] = 11
        chunks = prepare_chunks(resolve_plan(plan), lambda t, l: 'a', {'a': 1})
        self.assertEqual([c['pauseBefore'] for c in chunks], [0.0, BLOCK_PAUSE_SECONDS])

    def test_merges_language_runs_preserves_neutral_whitespace_and_source(self):
        envelope = resolve_plan(plan_for('Hola local, Open editor API 😀 é'))
        original = copy.deepcopy(envelope)
        calls = []
        def g2p(text, language):
            calls.append((text, language))
            return 'a'
        chunks = prepare_chunks(envelope, g2p, {'a': 1, ' ': 2})
        self.assertEqual(calls, [('Hola local, ', 'es'), ('Open editor ', 'en'), ('a pe i 😀 é', 'es')])
        self.assertTrue(chunks)
        self.assertEqual(envelope, original)

    def test_safe_long_paragraph_and_exact_510(self):
        for text in ['a' * 510, 'word ' * 300]:
            calls = []
            plan = plan_for(text)
            plan['narrationLength'] = len(text.rstrip())
            chunks = prepare_chunks(resolve_plan(plan), lambda t, l: calls.append(t) or t,
                                    {c: i for i, c in enumerate('aword ')})
            self.assertTrue(chunks)
            self.assertTrue(all(0 < len(c['phonemes']) <= 510 for c in chunks))
            self.assertEqual(''.join(c['text'] for c in chunks), text)
        self.assertEqual(len(prepare_chunks(resolve_plan(plan_for('a' * 510)), lambda t, l: t, {'a': 1})), 1)

    def test_unsplittable_protected_unit_fails(self):
        with self.assertRaises(ValueError):
            prepare_chunks(resolve_plan(plan_for(('command ' * 80).rstrip(), kind='inlineCode')),
                           lambda t, l: t, {c: 1 for c in 'command '})

    def test_expansion_and_structural_readiness_gate(self):
        envelope = resolve_plan(plan_for(('API ' * 900).rstrip()))
        self.assertFalse(envelope['synthesisReady'])
        with self.assertRaises(ValueError):
            prepare_chunks(envelope, lambda t, l: 'a', {'a': 1})

    def test_unknown_raw_vocabulary_and_empty_g2p_fail(self):
        for phonemes in ['a☃', '']:
            with self.subTest(phonemes=phonemes), self.assertRaises(ValueError):
                prepare_chunks(resolve_plan(plan_for('local')), lambda t, l: phonemes, {'a': 1})

    def test_angular_quotes_only_adapt_final_phonemes_with_trace(self):
        envelope = resolve_plan(plan_for('«local»'))
        chunks = prepare_chunks(envelope, lambda t, l: '«a»', {'a': 1, '"': 2})
        self.assertEqual(chunks[0]['rawPhonemes'], '«a»')
        self.assertEqual(chunks[0]['phonemes'], '"a"')
        self.assertEqual(chunks[0]['mappings'], [
            {'index': 0, 'rawIndex': 0, 'from': '«', 'codepoint': 'U+00AB', 'to': '"'},
            {'index': 2, 'rawIndex': 2, 'from': '»', 'codepoint': 'U+00BB', 'to': '"'}])
        self.assertEqual(envelope['structuralPlan']['original'], '«local»')

    # --- Prose punctuation absent from the installed Kokoro vocabulary (measured: ¡ ¿ « » [ ] { }) ---
    SPANISH_VOCAB = {c: 1 for c in 'ˈolaenkɛpwðʝuɾtɪ ,.!?;:"()—…“”'}

    def fails_with_symbol(self, plan, raw, vocab, codepoint):
        stderr = io.StringIO()
        with patch.object(sys, 'stderr', stderr), self.assertRaises(ValueError):
            prepare_chunks(resolve_plan(plan), lambda t, l: raw, vocab)
        self.assertEqual(stderr.getvalue(), 'unsupported-symbol: ' + codepoint + '\n')

    def test_spanish_inverted_marks_are_removed_from_final_phonemes_only(self):
        text = '¡Hola! ¿En qué puedo ayudarte hoy?'
        envelope = resolve_plan(plan_for(text))
        raw = '¡ˈola! ¿en kˈe pwˈeðo ˌaʝuðˈaɾte ˈoɪ?'
        vocab = {c: 1 for c in raw if c not in '¡¿'}
        chunks = prepare_chunks(envelope, lambda t, l: raw, vocab)
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0]['rawPhonemes'], raw)
        self.assertEqual(chunks[0]['phonemes'], 'ˈola! en kˈe pwˈeðo ˌaʝuðˈaɾte ˈoɪ?')
        self.assertNotRegex(chunks[0]['phonemes'], '[¡¿]')
        self.assertIn('!', chunks[0]['phonemes'])
        self.assertTrue(chunks[0]['phonemes'].endswith('?'))
        self.assertNotIn('  ', chunks[0]['phonemes'])
        self.assertEqual([(m['rawIndex'], m['codepoint'], m['to']) for m in chunks[0]['mappings']],
                         [(0, 'U+00A1', ''), (7, 'U+00BF', '')])
        self.assertEqual(envelope['structuralPlan']['original'], text)

    def test_removed_symbol_between_spaces_never_leaves_double_space(self):
        chunks = prepare_chunks(resolve_plan(plan_for('local')), lambda t, l: 'a ¿ a', {'a': 1, ' ': 2})
        self.assertEqual(chunks[0]['phonemes'], 'a a')
        self.assertEqual([(m['rawIndex'], m['codepoint']) for m in chunks[0]['mappings']],
                         [(2, 'U+00BF'), (3, 'U+0020')])

    def test_english_prose_punctuation_in_vocabulary_is_unchanged(self):
        raw = 'ɪts fˈaɪn — “ˌoʊkˈeɪ” nˈoʊ… (jˈɛs)? '.strip()
        chunks = prepare_chunks(resolve_plan(plan_for("It's fine - isn't it? (yes)", 'en')), lambda t, l: raw,
                                {c: 1 for c in raw})
        self.assertEqual(chunks[0]['phonemes'], raw)
        self.assertEqual(chunks[0]['mappings'], [])

    def test_unsupported_symbols_become_a_traced_pause_instead_of_failing(self):
        stderr = io.StringIO()
        with patch.object(sys, 'stderr', stderr):
            chunks = prepare_chunks(resolve_plan(plan_for('local')), lambda t, l: 'a[b}c', {'a': 1, 'b': 2, 'c': 3, ',': 4})
        self.assertEqual(chunks[0]['rawPhonemes'], 'a[b}c')
        self.assertEqual(chunks[0]['phonemes'], 'a,b,c')
        self.assertEqual([(m['rawIndex'], m['codepoint'], m['to']) for m in chunks[0]['mappings']],
                         [(1, 'U+005B', ','), (3, 'U+007D', ',')])
        self.assertEqual(stderr.getvalue(), 'unsupported-symbol-as-pause: U+005B\nunsupported-symbol-as-pause: U+007D\n')

    def test_adjacent_unsupported_symbols_collapse_into_one_pause(self):
        chunks = prepare_chunks(resolve_plan(plan_for('local')), lambda t, l: 'a[]b', {'a': 1, 'b': 2, ',': 3})
        self.assertEqual(chunks[0]['phonemes'], 'a,b')
        self.assertEqual([m['to'] for m in chunks[0]['mappings']], [',', ''])

    def test_unmeasured_or_unsafe_symbols_still_fail_with_generic_codepoint_line(self):
        for symbol, codepoint in [('[', 'U+005B'), ('}', 'U+007D'), ('☃', 'U+2603')]:
            with self.subTest(symbol=symbol):
                self.fails_with_symbol(plan_for('local'), 'a' + symbol, {'a': 1}, codepoint)

    def test_protected_technical_unit_never_gets_punctuation_stripped(self):
        self.fails_with_symbol(plan_for('¿x', kind='inlineCode'), '¿a', {'a': 1}, 'U+00BF')

    def test_510_limit_counts_final_string_after_adaptation(self):
        ok = prepare_chunks(resolve_plan(plan_for('x')), lambda t, l: '¿' + 'a' * 510, {'a': 1})
        self.assertEqual([len(c['phonemes']) for c in ok], [510])
        with self.assertRaises(ValueError):
            prepare_chunks(resolve_plan(plan_for('x')), lambda t, l: '¿' + 'a' * 511, {'a': 1})

    def test_packed_ranges_track_raw_and_final_when_a_symbol_is_removed(self):
        outputs = iter(['¿a', 'a', 'a'])
        chunk = prepare_chunks(resolve_plan(plan_for('Hola Open editor local')), lambda t, l: next(outputs),
                               {'a': 1, ' ': 2})[0]
        self.assertEqual((chunk['rawPhonemes'], chunk['phonemes']), ('¿a a a', 'a a a'))
        first, second = chunk['runs'][0], chunk['runs'][1]
        self.assertEqual((first['phonemeRange'], first['rawPhonemeRange']),
                         ({'start': 0, 'end': 1}, {'start': 0, 'end': 2}))
        self.assertEqual((second['phonemeRange'], second['rawPhonemeRange']),
                         ({'start': 2, 'end': 3}, {'start': 3, 'end': 4}))
        self.assertEqual(chunk['mappings'], [{'index': 0, 'rawIndex': 0, 'from': '¿', 'codepoint': 'U+00BF', 'to': ''}])

    def test_invalid_envelope_trace_rejected(self):
        envelope = resolve_plan(plan_for('local'))
        envelope['blocks'][0]['units'][0]['source']['end'] = 100
        with self.assertRaises(ValueError):
            prepare_chunks(envelope, lambda t, l: 'a', {'a': 1})


class ToneBlendTests(unittest.TestCase):
    """JT-01/JT-11: only `[..., 128:]` is interpolated; `[..., :128]` keeps the configured timbre."""

    INVALID_WEIGHTS = (-0.1, 1.1, float('nan'), float('inf'), -float('inf'),
                       '0.75', None, [], True, False)

    def test_invalid_weight_fails_before_chunks_styles_inference_or_write(self):
        envelope = resolve_plan(plan_for('local'))
        for donor in ('am_onyx', ''):
            for weight in self.INVALID_WEIGHTS:
                with self.subTest(donor=donor, weight=weight):
                    model = StyleModel({'em_alex': style_array(0), 'am_onyx': style_array(50000)})
                    phonemize = MagicMock(return_value='a')
                    with patch('narration_synthesis.prepare_chunks', wraps=prepare_chunks) as prepare, \
                            patch('soundfile.write') as write:
                        with self.assertRaisesRegex(ValueError, '^invalid-tone-weight$'):
                            synthesize_envelope(envelope, model, 'em_alex', 1, 'mock-only.wav',
                                                phonemize, tone_voice=donor, tone_weight=weight)
                        prepare.assert_not_called()
                        phonemize.assert_not_called()
                        self.assertEqual(model.reads, [])
                        self.assertEqual(model.styles_used, [])
                        write.assert_not_called()

    def test_blend_helper_rejects_invalid_weight_before_inspecting_styles(self):
        for weight in self.INVALID_WEIGHTS:
            with self.subTest(weight=weight), self.assertRaisesRegex(ValueError, '^invalid-tone-weight$'):
                blend_tone_style(object(), object(), weight)

    def synthesize(self, model, **tone):
        with patch('soundfile.write'):
            return synthesize_envelope(resolve_plan(plan_for('local')), model, 'em_alex', 1,
                                       'mock-only.wav', lambda t, l: 'a', **tone)

    def test_prosody_offset_splits_the_style_vector_in_half(self):
        self.assertEqual(STYLE_PROSODY_OFFSET, 128)

    def test_blend_disabled_hands_the_unblended_style_to_the_model(self):
        base = style_array(0)
        for tone in [{}, {'tone_voice': '', 'tone_weight': 0.0}, {'tone_voice': '', 'tone_weight': 0.75},
                     {'tone_voice': 'am_onyx', 'tone_weight': 0.0}]:
            with self.subTest(tone=tone):
                model = StyleModel({'em_alex': base, 'am_onyx': style_array(50000)})
                self.synthesize(model, **tone)
                # The donor is never resolved and the base array is passed through without a copy.
                self.assertEqual(model.reads, ['em_alex'])
                self.assertIs(model.styles_used[0], base)

    def test_blend_changes_only_the_prosody_half_and_preserves_dtype(self):
        import numpy as np
        base, donor = style_array(0), style_array(50000)
        original = base.copy()
        model = StyleModel({'em_alex': base, 'am_onyx': donor})
        self.synthesize(model, tone_voice='am_onyx', tone_weight=0.75)
        self.assertEqual(model.reads, ['em_alex', 'am_onyx'])
        blended = model.styles_used[0]
        self.assertIsNot(blended, base)
        self.assertEqual((blended.shape, blended.dtype), (base.shape, base.dtype))
        np.testing.assert_array_equal(blended[..., :128], original[..., :128])
        expected = (0.25 * original[..., 128:] + 0.75 * donor[..., 128:]).astype(np.float32)
        np.testing.assert_array_equal(blended[..., 128:], expected)
        self.assertFalse(np.array_equal(blended[..., 128:], original[..., 128:]))
        # A cached library array must never be mutated in place.
        np.testing.assert_array_equal(base, original)
        np.testing.assert_array_equal(donor, style_array(50000))

    def test_full_weight_takes_the_donor_prosody_half_verbatim(self):
        import numpy as np
        base, donor = style_array(0), style_array(50000)
        model = StyleModel({'em_alex': base, 'am_onyx': donor})
        self.synthesize(model, tone_voice='am_onyx', tone_weight=1.0)
        blended = model.styles_used[0]
        np.testing.assert_array_equal(blended[..., 128:], donor[..., 128:])
        np.testing.assert_array_equal(blended[..., :128], base[..., :128])

    def test_zero_weight_through_the_blend_helper_reproduces_the_base(self):
        import numpy as np
        base, donor = style_array(0), style_array(50000)
        np.testing.assert_array_equal(blend_tone_style(base, donor, 0.0), base)

    def test_a_donor_with_a_mismatched_shape_is_rejected(self):
        base = style_array(0)
        for shape in [(509, 1, 256), (510, 1, 255), (510, 256), (510, 1, 512)]:
            with self.subTest(shape=shape), self.assertRaises(ValueError) as caught:
                blend_tone_style(base, style_array(1, shape), 0.75)
            self.assertEqual(str(caught.exception), 'tone-shape-mismatch')

    def test_a_mismatched_donor_fails_synthesis_without_writing_audio(self):
        model = StyleModel({'em_alex': style_array(0), 'am_onyx': style_array(1, (510, 1, 255))})
        with patch('soundfile.write') as write, self.assertRaises(ValueError) as caught:
            synthesize_envelope(resolve_plan(plan_for('local')), model, 'em_alex', 1, 'mock-only.wav',
                                lambda t, l: 'a', tone_voice='am_onyx', tone_weight=0.75)
        self.assertEqual(str(caught.exception), 'tone-shape-mismatch')
        write.assert_not_called()

    def test_blend_is_rank_agnostic_for_the_documented_two_dimensional_shape(self):
        import numpy as np
        base, donor = style_array(0, (1, 256)), style_array(9000, (1, 256))
        blended = blend_tone_style(base, donor, 1.0)
        self.assertEqual((blended.shape, blended.dtype), (base.shape, base.dtype))
        np.testing.assert_array_equal(blended[..., :128], base[..., :128])
        np.testing.assert_array_equal(blended[..., 128:], donor[..., 128:])

    def test_speed_validation_still_precedes_any_style_resolution(self):
        base, donor = style_array(0), style_array(50000)
        model = StyleModel({'em_alex': base, 'am_onyx': donor})
        with patch('soundfile.write'), self.assertRaises(ValueError) as caught:
            synthesize_envelope(resolve_plan(plan_for('local')), model, 'em_alex', 3, 'mock-only.wav',
                                lambda t, l: 'a', tone_voice='am_onyx', tone_weight=0.75)
        self.assertEqual(str(caught.exception), 'invalid-speed')
        self.assertEqual(model.reads, [])

class SentencePauseTests(unittest.TestCase):
    def test_splits_after_sentence_marks_and_long_clauses_with_their_pause(self):
        text = 'aaaa aaaa aaaa aaaa aaaa. bbbb bbbb bbbb? cccc cccc cccc cccc cccc, dddd dddd dddd dddd dddd.'
        self.assertEqual(split_for_pauses(text), [
            ('aaaa aaaa aaaa aaaa aaaa.', SENTENCE_PAUSE_SECONDS),
            ('bbbb bbbb bbbb?', SENTENCE_PAUSE_SECONDS),
            ('cccc cccc cccc cccc cccc,', CLAUSE_PAUSE_SECONDS),
            ('dddd dddd dddd dddd dddd.', 0.0)])

    def test_short_clauses_stay_with_their_sentence_and_marks_without_a_following_space_do_not_split(self):
        self.assertEqual(split_for_pauses('si, no. ok'), [('si, no.', SENTENCE_PAUSE_SECONDS), ('ok', 0.0)])
        self.assertEqual(split_for_pauses('a.b c?d'), [('a.b c?d', 0.0)])

    def test_closing_quotes_stay_with_the_sentence_and_inverted_marks_never_split(self):
        self.assertEqual(split_for_pauses('"hola." adios'), [('"hola."', SENTENCE_PAUSE_SECONDS), ('adios', 0.0)])
        self.assertEqual(split_for_pauses('¿a? ¡b! c'), [('¿a?', SENTENCE_PAUSE_SECONDS), ('¡b!', SENTENCE_PAUSE_SECONDS), ('c', 0.0)])

    def test_no_marks_blank_and_trailing_mark_yield_one_piece_without_trailing_pause(self):
        self.assertEqual(split_for_pauses('aaa bbb'), [('aaa bbb', 0.0)])
        self.assertEqual(split_for_pauses('aaa.'), [('aaa.', 0.0)])
        self.assertEqual(split_for_pauses('   '), [])

    def test_synthesis_calls_the_model_per_sentence_and_inserts_explicit_silence(self):
        import numpy as np
        envelope = resolve_plan(plan_for('local'))
        chunk = {'phonemes': 'aaaa aaaa aaaa aaaa aaaa. bbbb bbbb bbbb.', 'pauseBefore': 0.0}
        calls, written = [], []
        class Model:
            tokenizer = type('T', (), {'vocab': {}})()
            def get_voice_style(self, voice): return 'style'
            def create(self, text, **kwargs):
                calls.append((text, kwargs))
                return np.ones(100, dtype=np.float32) * 0.1, 24000
        with patch('narration_synthesis.prepare_chunks', return_value=[chunk]), \
                patch('soundfile.write', side_effect=lambda path, data, *a, **k: written.append(data)):
            result = synthesize_envelope(envelope, Model(), 'em_alex', 1, 'mock-only.wav', lambda t, l: t)
        self.assertEqual([c[0] for c in calls], ['aaaa aaaa aaaa aaaa aaaa.', 'bbbb bbbb bbbb.'])
        self.assertTrue(all((k['sentence_pause'], k['clause_pause']) == (0.0, 0.0) for _, k in calls))
        silence = int(SENTENCE_PAUSE_SECONDS * 24000)
        self.assertEqual(len(written[0]), 100 + silence + 100)
        self.assertEqual(float(written[0][100:100 + silence].max()), 0.0)
        self.assertEqual(result['samples'], 200 + silence)


if __name__ == '__main__':
    unittest.main()
