# Yoga Pose Engine (backend API)

FastAPI service that powers the Yoga Therapy app's Live Pose Corrector. It runs
MoveNet (TFLite) for body keypoints and a small classifier for the pose label,
then returns rule-based corrections.

In production it runs on **AWS Lambda** as a container image behind API
Gateway; see [Deployment](#deployment).

## Layout

```
yoga_pose_engine.py         FastAPI app (routes, gating, correction rules)
train_movenet_classifier.py CLI: train the classifier head
eval_pose_metrics.py        CLI: precision/recall/F1 on the test split
utils/                      shared by all three — this is what prevents skew
  ├── paths.py              filesystem layout
  ├── label_utils.py        dataset folder name -> canonical class label
  ├── preprocessing.py      image -> 34-value feature vector (no TensorFlow)
  ├── movenet.py            TFLite keypoint runtime (lazy TF import)
  ├── dataset.py            labelled folders -> feature matrix
  └── model.py              classifier architecture / train / save / load
lambda_handler.py           AWS Lambda entry point (wraps the app with Mangum)
Dockerfile.lambda           Lambda container image (the hosted API)
Dockerfile                  plain uvicorn image for any other Docker host
tests/                      pytest suite (runs without TensorFlow)
k8s/                        Minikube-oriented Deployment + Service
```

The trainer, the evaluator and the server all extract features through
`utils/dataset.py` → `utils/preprocessing.py`. Training and serving therefore
apply the identical square crop, keypoint normalization and body-presence gate
by construction rather than by convention.

## Endpoints

- `GET /health` — liveness/model-availability probe (returns JSON). Cheap by
  design: it does not force a model load.
- `POST /analyze-pose` — body `{ image_base64, session_id?, source, experience_level }`
  → `{ pose, confidence, corrections, distances, probabilities, debug_image_base64 }`

## Training

```bash
# extract (cached), split, train -- the shipped recipe
python train_movenet_classifier.py --augment-mirror --augment-arms 2 --restarts 8
python train_movenet_classifier.py --cv 5 --augment-mirror --augment-arms 2   # per-class CV report
python eval_pose_metrics.py                           # leak-free test set
python fetch_wikimedia_testset.py                     # independent test photos (once)
python eval_pose_metrics.py --test-root dataset_wikimedia
```

Feature extraction over the full dataset is cached to
`models/feature_cache_<variant>.npz`; later runs reuse it. `--rebuild-cache` forces
re-extraction (required after any preprocessing, label-space or data-cleaning
change). Images are decoded with the same `utils.preprocessing.decode_image`
the server uses (EXIF rotation, downscale), then padded to a square.

`--augment-mirror` adds a left-right mirrored copy of each training sample
(the same pose done to the other side), applied after the split so
validation stays unaugmented. It was the best option on the grouped
validation split over seeds 42/7/2024 (macro F1 0.669 vs 0.656 without).
Joint-angle input features were also tried: they helped only while the data
still had the label conflicts below, and were dropped once it was cleaned.

`--augment-arms 2` fixes tree pose with the arms out to the sides being read
as warrior (a Wikimedia test photo scored warrior 0.95). Tree pose is the
legs; the arms may be overhead, in prayer, out to the sides or on the hips.
But only 1 of 461 tree training samples had the arms out, against 163 of 731
warrior samples, so the classifier had learned "arms out = warrior". The flag
adds two copies of each tree training sample with the elbows and wrists of a
random upright-pose sample (`ARM_DONOR_POSES`; `transplant_arms` in
`utils/preprocessing.py`). Over 5-fold CV × seeds 42/7/2024:

| | held-out trees given warrior T-arms, served | macro F1 | tree served | tree→warrior / warrior→tree |
|---|---|---|---|---|
| mirror only | 0.29 | 0.777 | 0.819 | 37 / 23 |
| **+ `--augment-arms 2`** | **0.84** | **0.776** | **0.902** | **6 / 46** |
| + same for warrior too | 0.82 | 0.751 | 0.855 | 81 / 19 |

Single training runs with the flag vary more: across six runs on the same
split, held-out trees misread as warrior ranged 0–21, and the lowest
validation loss picked the good runs. `--restarts 8` trains eight times and
keeps the lowest validation loss (selection uses the validation split only,
never a test set).

### Data cleaning

`utils.dataset.build_feature_dataset` applies these rules (the last three are
reported in its summary line):

- **Mixed folders** (`MIXED_FOLDERS`). `Urdhva Mukha Svsnssana/` (upward dog)
  held two datasets: 105 `*UMS_*` upward-dog images and 274 images from a web
  scrape of "cobra pose" (`Baby-Cobra.jpg`, `bhujangasana_yoga.png`,
  `images (12).jpg`, …), all of which show cobra (reviewed by eye on contact
  sheets). Only the `UMS` files train as upward dog; the rest train as cobra.
  Cobra's CV F1 went 0.667 → 0.845 (served 0.34 → 0.74). Upward dog is left
  with 61 samples — see the upward-dog rule below.
- **Label conflicts.** The synthetic 3D-render images are named
  `<actor><n>_<pose><frame>` (`guy2_cobra065.jpg`). 200 cobra frames were also
  filed under the upward-dog training folder as byte-identical copies of files
  in `cobra/` (40 more in the test folder), so the same image was labelled
  both ways. A file whose name names a different pose than its folder is
  skipped, as is an identical image already seen under another label.
- **Duplicates.** Byte-identical copies under the same label (e.g. 418 images
  in both `tree/` and `Vrksasana/`) are counted once.
- **Train/test leakage.** 1,143 of the 3,425 test images are byte-identical
  copies of training images. The evaluator passes the training set's hashes
  (`exclude_hashes`) so those are not scored as held out.

### Label-space changes

- `hasta_padasana` (Surya steps 3 & 10) is trained as `forward_bend`: it is
  the standing forward fold, and as its own class cross-validation predicted
  42 of its 52 images as `forward_bend` (F1 0.105).
- `dandasana` (Surya plank) is excluded: 6 usable images after
  deduplication, 1 predicted correctly. The app hides "Test This Pose" for
  that step.
- `ashwa_sanchalanasana` stays separate (its confusions are with cobra, not
  low lunge) and now has its own correction rules — it used to borrow Low
  Lunge's "raise your arms overhead" cue, which is wrong with hands down.

### Results

Three measurements, because no single one is enough:

- **5-fold grouped cross-validation** (`--cv 5 --augment-mirror`) — scores all
  24 classes; each estimate averages 5 models, so one training run's luck
  matters less.
- **Leak-free test set** — the original test folder minus copies of training
  images. 6 of the 24 classes have no test images left in it.
- **Wikimedia Commons test set** — 238 freely licensed photos from a different
  source than all training data, hand-reviewed and checked for near-duplicates
  of training images (`fetch_wikimedia_testset.py`). Small (1–25 per class),
  so per-class numbers are noisy; useful as an independent overall check.

| model | CV acc | CV macro F1 | test acc | test macro F1 (18 cl.) | Wikimedia acc | Wikimedia macro F1 |
|---|---|---|---|---|---|---|
| original (cropped features, uncleaned data) | — | — | 0.829 | 0.746 | — | — |
| cleaned + mirror, 24 classes, MoveNet Lightning | 0.777 | 0.710 | 0.842 | 0.778 | 0.793 | 0.611 |
| same, MoveNet Thunder | 0.822 | 0.782 | 0.889 | 0.828 | 0.800 | 0.652 |
| same + `--augment-arms 2 --restarts 8` | 0.815¹ | 0.776¹ | 0.877 | 0.808 | 0.805 | 0.678 |
| same, upward-dog folder cleaned + upward-dog rule | 0.835² | 0.763² | 0.875 | 0.800 | 0.805 | 0.687 |
| **shipped:** same + tree rule | **0.835²** | **0.763²** | **0.875** | **0.804** | **0.819** | **0.729** |

¹ Mean of seeds 42/7/2024; the row above scores 0.820 / 0.777 under the same
three seeds, so CV is unchanged. The leak-free test drop comes from classes the
change doesn't touch (cobra, low lunge, seated forward bend), i.e.
run-to-run variance; tree goes 0.978 → 0.985 F1 there and 1/2 → 2/2 on
Wikimedia.

² Seed 42, classifier only, on the relabelled data (so not directly
comparable with the rows above: 274 samples changed class). Wikimedia, with
the rule: cobra 8/12 → 12/12, upward dog 1/6 → 3/6, Ashwa Sanchalanasana
2/6 → 3/6. This retrain leaned pranamasana toward tree (Wikimedia top-1
3/4 → 1/4); the tree rule below fixes that without retraining.

Per class, for the poses that were weakest at the start (F1):

| class | original (test) | Lightning (CV) | **Thunder (CV)** | Thunder (test) | Thunder (Wikimedia) |
|---|---|---|---|---|---|
| butterfly_pose | 0.354 | 0.620 | **0.696** | 0.779 | 0.875 |
| seated_twist | 0.596 | 0.589 | **0.729** | 0.752 | 0.846 |
| cobra_pose | 0.910 | 0.626 | **0.654** | 0.976 | 0.593 |
| upward_dog | — | 0.360 | **0.480** | — | 0.364 |

**Why Thunder.** MoveNet Thunder (256px input) finds keypoints more accurately
than Lightning (192px), especially for floor poses, and wins on all three
measurements overall. It costs ~27 ms per frame vs ~7 ms (local CPU), small
next to the network round trip. Select a variant with `MOVENET_VARIANT`
(default `thunder`); the classifier must be trained on the same variant's
keypoints, and each variant has its own feature cache.

Scores published here before the data cleanup were computed on the leaky test
set and overstate generalization.

### Upward dog: a geometry rule on top of the classifier

After the cleanup the classifier has 61 upward-dog samples (augmented copies
of ~14 photos) against 615 cobra and almost never answers upward dog (CV
recall 0.10). Oversampling them 4× or 8× raised CV recall to 0.3–0.5 but
found 0–1 of the 6 Wikimedia upward dogs, i.e. it learned those photos, not
the pose. What does separate the poses on real photos is that upward dog
lifts the hips and knees off the floor.

`utils/pose_rules.py` (mirrored in `packages/pose-core/src/rules.ts`, applied
by the server, the evaluator and the lab fixtures): when cobra is the top
class and the body has near-straight arms (≥145°) and legs (both knees
≥120°), hips 0.325–0.60 torso lengths above the wrist–ankle floor line and
knees ≥0.04 above it, the cobra and upward-dog probabilities swap. All
thresholds are set on training features; the knee-angle and maximum-hip
limits keep it off the Surya lunge, which the first version flagged on
Wikimedia. On training data it finds 21/61 upward dogs and flags 27/615
cobras, 0/47 lunges, 0/192 low lunges. `eval_pose_metrics.py --no-rules`
scores the classifier alone.

**The real fix is more upward-dog images** (`docs/RECORDING_GUIDE.md`,
`extract_video_frames.py`); with enough of them the rule can go.

### Tree: needs a raised foot

The tree arm transplants (`--augment-arms`) taught the classifier that tree
can have any arms, so straight-legged standing poses with prayer or raised
arms drift to tree: out of fold, 12 of 47 pranamasana samples on one seed,
plus hasta uttanasana and tadasana. Retraining didn't fix it (transplanting
arms only onto bent-knee trees changed nothing beyond noise).

The second rule in `utils/pose_rules.py`: when tree is the top class but both
knees are straight (≥160°) and both feet level (ankle height gap < 0.15
torso lengths), tree swaps with the classifier's second choice. Knee angle
alone would drop side-view trees, whose bent knee points at the camera and
reads straight, but their raised foot still shows. Thresholds come from
training data (standing poses' 95th-percentile foot gap: pranamasana 0.13,
tadasana 0.09; tree's median: 1.19). On out-of-fold predictions (seeds 42, 7)
it fixed 23 wrong-tree answers (14 pranamasana) and lost 6 trees, all
top-down 3D renders with the raised foot hidden. Wikimedia: pranamasana
1/4 → 4/4, tree precision 0.40 → 1.00 (still 2/2 found), no change in
classifier weights.

### Per-class weak spots (cross-validation, Thunder)

"served" is the share of a class the API reports correctly *above the
confidence cutoff* (0.70) — what a user experiences in image mode:

| class | n | CV F1 | served |
|---|---|---|---|
| upward_dog³ | 61 | 0.174 | 0.000 |
| ashwa_sanchalanasana | 47 | 0.468 | 0.191 |
| hasta_uttanasana | 52 | 0.639 | 0.154 |
| cobra_pose³ | 615 | 0.845 | 0.743 |
| butterfly_pose | 277 | 0.696 | 0.357 |
| seated_twist | 170 | 0.729 | 0.400 |

³ After the upward-dog folder cleanup (others predate it), classifier only:
the upward-dog rule is what serves upward dog.

**Confidence cutoffs.** Single images use `MIN_CLASS_PROB = 0.70`: on
out-of-fold predictions 94.3% of reported poses are correct and 70.4% of
frames get a pose. Live frames use `MIN_CLASS_PROB_LIVE = 0.60` because they
also pass the 3-of-5 stability vote: simulated on out-of-fold predictions,
report precision stays above 99% while a pose is reported in 72% of windows
(62% at 0.70). The simulation treats frames as independent; real consecutive
frames are correlated, so the vote filters less than that in practice.

**What would fix the remaining weak classes is more unique training images**
— see `docs/RECORDING_GUIDE.md` and `extract_video_frames.py`.

### Label space — 24 classes

Folder names are normalized to canonical labels by `utils/label_utils.py`, which
merges duplicates (`Trikonasana` / `traingle` / `triangle` → `triangle_pose`;
`Adho Mukha Svanasana` → `downward_dog`).

The dataset's `no_pose/` folder normalizes to `unknown`, which is in
`EXCLUDED_LABELS` and **not trained**. The body-presence gate already rejects
frames without a visible person before the classifier runs, so those images
were filtered out anyway (400 raw → 25 surviving) and the class had zero test
coverage — an output neuron that could never be evaluated. Feature extraction
skips the folder and reports the count under `skipped_excluded_class`.

### Why the split is grouped and stratified

Features are appended class by class, so the matrix is **sorted by label**.
Keras' `validation_split` takes the *last* rows *before* shuffling, which
carves off whole classes — validation ends up containing poses that never
appear in training. That produces a ~50-point train/val gap that looks exactly
like overfitting but is a split artifact. Measured on this dataset:

| split | train acc | val acc | val loss | gap |
|---|---|---|---|---|
| `validation_split=0.2` (class-ordered) | 0.895 | 0.406 | 27.90 ↑ | 48.9 pts |
| grouped + stratified | 0.839 | 0.796 | 0.67 ↓ | 4.3 pts |

Same data, same architecture — only the split changed. Reproduce the broken
behaviour with `--legacy-split`.

A val loss of ~28 alongside 40% accuracy is the tell: that combination is not
what genuine overfitting looks like. It means some validation samples were
assigned near-zero probability — i.e. their class was absent from training.

The split is also **grouped**: the dataset contains horizontal-flip twins
(`1.jpg` / `1_flipped.jpg`) and consecutive video frames (`annotated_000001…`,
`girl1_warrior046/048/049`). A plain random split puts near-identical frames on
both sides, so validation would score memorization. `utils/splits.py` derives a
group key per file and assigns whole groups.

### Regularization

Chosen by ablation on the corrected split, not by assumption (these runs
predate the data cleaning above, so absolute numbers are not comparable):

| config | val loss | val acc |
|---|---|---|
| none | 0.805 | 0.785 |
| **dropout 0.2** | **0.635** | **0.809** |
| dropout 0.3 + L2 1e-4 | 0.756 | 0.791 |
| inverse-frequency class weights | 0.811 | 0.808 |
| dropout 0.2 + class weights | 0.731 | 0.780 |

Dropout 0.2 is the default — best on both val loss and val accuracy. Adding L2
hurts. Class weighting roughly matches on accuracy but is much worse on loss
(less-calibrated confidence, which matters because the API gates predictions at
`MIN_CLASS_PROB = 0.70`). Both stay off; re-test with `--l2` / `--class-weight`.

Training runs to a 200-epoch ceiling with early stopping on `val_loss`
(patience 10, best weights restored).

Note the model has real run-to-run variance: across seeds 42/7/2024 validation
accuracy lands at 0.793 / 0.801 / 0.819. Aggregate numbers are stable to about
±1.5 points, but per-class F1 for the small classes (`butterfly_pose` n=42,
`childs_pose` n=30) swings much more than that. Do not read a single run's
per-class figures as a precise estimate.

## Exports for the web app

The web app runs MoveNet and the classifier in the browser (`web/`,
`packages/pose-core`). Two scripts keep it in step with this backend:

```bash
python export_web_artifacts.py   # classifier weights + thresholds -> packages/pose-core/models/
python export_lab_fixtures.py    # parity photos + reference outputs -> web/public/lab/fixtures/
```

Rerun `export_web_artifacts.py` after retraining: `tests/test_web_exports.py`
and pose-core's tests fail while the exported classifier is stale.
`export_lab_fixtures.py` needs the Wikimedia set (`fetch_wikimedia_testset.py`)
and TensorFlow or LiteRT. It only redistributes CC0, public-domain and CC BY
photos, credited in the fixtures' `ATTRIBUTION.md`.

## Tests

The suite stubs both model runtimes through FastAPI's dependency overrides, so
it needs neither TensorFlow nor the trained artifacts and finishes in about a
second:

```bash
cd backend
python -m venv .venv-test
.venv-test\Scripts\activate      # macOS/Linux: source .venv-test/bin/activate
pip install -r requirements-dev.txt
pytest
```

Covers the health probe, the `/analyze-pose` request path (confidence gate,
body-presence gate, live-mode stability filter, experience levels, malformed
input), label normalization, and the preprocessing invariants that pin the
train/serve contract.

## Run locally

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate          # Windows   (macOS/Linux: source .venv/bin/activate)
pip install -r requirements.txt
uvicorn yoga_pose_engine:app --host 0.0.0.0 --port 8000
# open http://localhost:8000/health
```

`requirements.txt` includes full TensorFlow for training and evaluation. The
server itself doesn't need it: MoveNet runs on LiteRT and the classifier runs
in NumPy (`utils.model.NumpyClassifier`), so the hosted images install the
much smaller `requirements-space.txt`. It loads `models/pose_classifier.npz`,
a plain-NumPy copy of the `.keras` weights, because reading the `.keras` file
needs h5py, which cost ~2.8 s of a Lambda cold start. Training writes the
`.npz` automatically. If you replace the `.keras` file some other way, run
`python export_classifier_npz.py`; a test fails until the two match.

## Deployment

The hosted API runs on **AWS Lambda** (`us-east-1`) as a container image behind
an API Gateway HTTP API. The app reaches it through `HOSTED_API_URL` in
[`src/config/poseApi.js`](../src/config/poseApi.js).

- `Dockerfile.lambda` builds the image: the serving dependencies from
  `requirements-space.txt`, the Lambda Runtime Interface Client, and
  `lambda_handler.py`, which wraps the unchanged FastAPI app with Mangum.
- [`deploy-lambda-backend.yml`](../.github/workflows/deploy-lambda-backend.yml)
  runs on every push to `main` that touches `backend/`. It builds the image,
  smoke-tests it with `smoke_test_image.py`, pushes it to ECR, creates or
  updates the Lambda function (30 s timeout, 2 GB memory) and applies API
  Gateway throttling (10 requests/s, burst 20). It needs the
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` repository secrets.
- Check a deploy with `GET /health` on the API URL.

The plain `Dockerfile` runs the same app with uvicorn on `$PORT` (7860 by
default) for any other Docker host, such as Render or the Minikube setup in
`k8s/`.

### Cold starts

The first request after the function has been idle starts a new container, so
it is noticeably slower than the ones after it. If the app shows "Analysis
server unreachable" on first open, wait a few seconds and tap
**Retry Connection**.
