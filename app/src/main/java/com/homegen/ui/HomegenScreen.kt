package com.homegen.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.BottomSheetScaffold
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberBottomSheetScaffoldState
import androidx.compose.material3.rememberStandardBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.homegen.assets.data.CatalogRepository
import com.homegen.assets.model.Catalog
import com.homegen.assets.model.MaterialEntry
import com.homegen.assets.model.PlaceableEntry
import com.homegen.assets.ui.CatalogPanel
import com.homegen.designer3d.commands.CommandStack
import com.homegen.designer3d.input.GestureHandler
import com.homegen.designer3d.input.InteractionController
import com.homegen.designer3d.input.InteractionMode
import com.homegen.designer3d.rendering.FilamentSurfaceManager
import com.homegen.electrical.ElectricalLayer
import com.homegen.electrical.ElectricalOverlayController
import com.homegen.spatial.GisApiKeyStore
import com.homegen.spatial.GisIngestionClient
import com.homegen.spatial.SpatialCoreJni
import com.homegen.styles.model.DesignStyle
import com.homegen.styles.ui.DesignStyleBrowser
import com.homegen.templates.ui.RoomTemplatePanel
import com.ktheme.android.KthemeComposeTheme
import com.ktheme.android.ui.KthemeBadge
import com.ktheme.android.ui.KthemeBadgeVariant
import com.ktheme.android.ui.KthemeButton
import com.ktheme.android.ui.KthemeButtonVariant
import com.ktheme.android.ui.KthemeIconButton
import com.ktheme.android.ui.KthemeNavigationRail
import com.ktheme.android.ui.KthemeNavigationRailItem
import com.ktheme.android.ui.KthemeText
import com.ktheme.android.ui.KthemeTextVariant
import kotlinx.coroutines.launch

/**
 * Represents which full-screen overlay is currently shown.
 */
private enum class OverlayScreen {
    NONE,
    STYLE_BROWSER,
    ROOM_TEMPLATES,
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomegenScreen(
    surfaceManager: FilamentSurfaceManager,
    commandStack: CommandStack,
    interactionController: InteractionController,
    catalogRepository: CatalogRepository,
) {
    val scope = rememberCoroutineScope()
    var catalog by remember { mutableStateOf<Catalog?>(null) }
    var electricalMode by remember { mutableStateOf(false) }
    var overlayLegend by remember { mutableStateOf<String?>(null) }
    var currentMode by remember { mutableStateOf<InteractionMode>(InteractionMode.Select) }
    var currentFloor by remember { mutableIntStateOf(0) }
    var showLevelPropertiesDialog by remember { mutableStateOf(false) }
    var levelProperties by remember {
        mutableStateOf(
            LevelProperties(
                name = "Floor 1",
                elevationInches = 0.0,
                storyHeightInches = 106.0,
                slabThicknessInches = 10.0,
                ceilingHeightInches = 96.0,
                isSubterranean = false,
            ),
        )
    }
    var overlayScreen by remember { mutableStateOf(OverlayScreen.NONE) }
    var activeStyle by remember { mutableStateOf<DesignStyle?>(null) }
    var showGisDialog by remember { mutableStateOf(false) }
    var activeGisAttribution by remember { mutableStateOf<String?>(null) }

    val appContext = LocalContext.current
    val gisKeyStore = remember(appContext) { GisApiKeyStore(appContext) }
    val gisClient = remember(gisKeyStore) { GisIngestionClient(gisKeyStore) }
    val spatialCore = remember { SpatialCoreJni() }
    DisposableEffect(spatialCore) {
        onDispose { spatialCore.close() }
    }

    val canUndo by commandStack.canUndo.collectAsState()
    val canRedo by commandStack.canRedo.collectAsState()

    val editingContext = remember {
        AndroidEditingContext(
            onShowOverlay = { overlayLegend = "" },
            onHideOverlay = { overlayLegend = null },
            onSetLegend = { _, text -> overlayLegend = text },
        )
    }
    val electricalLayer = remember { ElectricalLayer() }
    val overlayController = remember { ElectricalOverlayController(editingContext) }

    val scaffoldState = rememberBottomSheetScaffoldState(
        bottomSheetState = rememberStandardBottomSheetState(
            initialValue = SheetValue.Hidden,
            skipHiddenState = false,
        ),
    )

    LaunchedEffect(Unit) {
        catalog = catalogRepository.loadCatalog()
    }

    // Full-screen overlays (Design Styles, Room Templates)
    when (overlayScreen) {
        OverlayScreen.STYLE_BROWSER -> {
            DesignStyleBrowser(
                onStyleSelected = { style ->
                    activeStyle = style
                    overlayScreen = OverlayScreen.NONE
                },
                onDismiss = { overlayScreen = OverlayScreen.NONE },
            )
            return
        }
        OverlayScreen.ROOM_TEMPLATES -> {
            RoomTemplatePanel(
                onTemplateSelected = { template ->
                    // Template selected - would create room with placements
                    overlayScreen = OverlayScreen.NONE
                },
                onDismiss = { overlayScreen = OverlayScreen.NONE },
            )
            return
        }
        OverlayScreen.NONE -> { /* Show main editor below */ }
    }

    BottomSheetScaffold(
        scaffoldState = scaffoldState,
        sheetContent = {
            catalog?.let { cat ->
                CatalogPanel(
                    catalog = cat,
                    repository = catalogRepository,
                    activeStyleTag = activeStyle?.id,
                    onMaterialPicked = { entry: MaterialEntry ->
                        interactionController.mode = InteractionMode.Paint(
                            materialRef = entry.material.texturePath,
                        )
                        currentMode = interactionController.mode
                        scope.launch { scaffoldState.bottomSheetState.hide() }
                    },
                    onPlaceablePicked = { entry: PlaceableEntry ->
                        interactionController.mode = InteractionMode.FurnitureDrag(
                            catalogRef = entry.placeable.modelPath,
                            name = entry.name,
                        )
                        currentMode = interactionController.mode
                        scope.launch { scaffoldState.bottomSheetState.hide() }
                    },
                )
            } ?: KthemeText("Loading catalog...", modifier = Modifier.padding(16.dp), variant = KthemeTextVariant.Muted)
        },
        sheetPeekHeight = 0.dp,
    ) { innerPadding ->
        val currentColorScheme = MaterialTheme.colorScheme
        LaunchedEffect(currentColorScheme) {
            surfaceManager.updateTheme(currentColorScheme)
        }

        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            // Filament SurfaceView with gesture handler
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    surfaceManager.createSurfaceView(ctx).also { sv ->
                        sv.setOnTouchListener(GestureHandler(interactionController))
                    }
                },
            )

            // Overlay legend
            overlayLegend?.let { legend ->
                if (legend.isNotEmpty()) {
                    KthemeText(
                        text = legend,
                        modifier = Modifier
                            .align(Alignment.TopStart)
                            .padding(12.dp),
                        style = MaterialTheme.typography.bodySmall,
                        variant = KthemeTextVariant.Primary,
                    )
                }
            }

            // Active mode indicator
            if (currentMode !is InteractionMode.Select) {
                val modeName = when (currentMode) {
                    is InteractionMode.WallDraw -> "Wall Draw"
                    is InteractionMode.RoomDraw -> "Room Draw"
                    is InteractionMode.FurnitureDrag -> "Place Furniture"
                    is InteractionMode.Paint -> "Paint"
                    else -> ""
                }
                KthemeBadge(
                    text = modeName,
                    variant = KthemeBadgeVariant.Brand,
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .padding(top = 12.dp),
                    shape = RoundedCornerShape(KthemeComposeTheme.layout.cornerControlDp.dp),
                    style = MaterialTheme.typography.labelMedium,
                )
            }

            // Active style indicator
            activeStyle?.let { style ->
                KthemeBadge(
                    text = "Style: ${style.name}",
                    variant = KthemeBadgeVariant.Highlight,
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(start = 12.dp, top = 40.dp),
                    shape = RoundedCornerShape(KthemeComposeTheme.layout.cornerTileDp.dp),
                    style = MaterialTheme.typography.labelSmall,
                )
            }

            // Top-right: Undo/Redo
            Row(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(8.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                KthemeIconButton(
                    onClick = { commandStack.undo() },
                    enabled = canUndo,
                    modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp),
                ) {
                    KthemeText("↩", style = MaterialTheme.typography.titleLarge)
                }
                KthemeIconButton(
                    onClick = { commandStack.redo() },
                    enabled = canRedo,
                    modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp),
                ) {
                    KthemeText("↪", style = MaterialTheme.typography.titleLarge)
                }
            }

            // Right side: Floor selector
            FloorSelector(
                currentFloor = currentFloor,
                onFloorUp = {
                    val newFloor = (currentFloor + 1).coerceIn(-2, 5)
                    if (newFloor != currentFloor) {
                        currentFloor = newFloor
                        levelProperties = levelProperties.copy(
                            name = if (newFloor < 0) "Basement ${-newFloor}" else "Floor ${newFloor + 1}",
                            elevationInches = newFloor * levelProperties.storyHeightInches,
                            isSubterranean = newFloor < 0,
                        )
                        surfaceManager.sceneController.setFloorLevel(currentFloor)
                    }
                },
                onFloorDown = {
                    val newFloor = (currentFloor - 1).coerceIn(-2, 5)
                    if (newFloor != currentFloor) {
                        currentFloor = newFloor
                        levelProperties = levelProperties.copy(
                            name = if (newFloor < 0) "Basement ${-newFloor}" else "Floor ${newFloor + 1}",
                            elevationInches = newFloor * levelProperties.storyHeightInches,
                            isSubterranean = newFloor < 0,
                        )
                        surfaceManager.sceneController.setFloorLevel(currentFloor)
                    }
                },
                minFloor = -2,
                maxFloor = 5,
                elevationBadge = "${if (levelProperties.elevationInches >= 0) "+" else ""}${levelProperties.elevationInches.toInt()}\"",
                onEditProperties = { showLevelPropertiesDialog = true },
                modifier = Modifier
                    .align(Alignment.CenterEnd)
                    .padding(8.dp),
            )

            if (showLevelPropertiesDialog) {
                LevelPropertiesDialog(
                    initialProperties = levelProperties,
                    onConfirm = { updated ->
                        levelProperties = updated
                        showLevelPropertiesDialog = false
                    },
                    onDismiss = { showLevelPropertiesDialog = false },
                )
            }

            if (showGisDialog) {
                GisImportDialog(
                    keyStore = gisKeyStore,
                    gisClient = gisClient,
                    spatialCore = spatialCore,
                    onImported = { bundle ->
                        val licSuffix = if (bundle.aggregatedLicenses.isNotEmpty()) {
                            " · " + bundle.aggregatedLicenses.joinToString(" · ")
                        } else {
                            ""
                        }
                        activeGisAttribution = bundle.aggregatedAttribution + licSuffix
                        showGisDialog = false
                    },
                    onDismiss = { showGisDialog = false },
                )
            }

            activeGisAttribution?.let { attr ->
                if (attr.isNotBlank()) {
                    KthemeBadge(
                        text = attr,
                        variant = KthemeBadgeVariant.Highlight,
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(end = 12.dp, bottom = 92.dp),
                        shape = RoundedCornerShape(KthemeComposeTheme.layout.cornerTileDp.dp),
                        style = MaterialTheme.typography.labelSmall,
                    )
                }
            }

            // Adaptive Navigation (Rail >= 720dp vs Bar < 720dp)
            val screenWidth = LocalConfiguration.current.screenWidthDp
            val layoutConfig = KthemeComposeTheme.layout
            val navItems = listOf(
                NavigationToolItem("select", "Select", currentMode is InteractionMode.Select) {
                    interactionController.mode = InteractionMode.Select
                    currentMode = InteractionMode.Select
                },
                NavigationToolItem("wall", "Wall", currentMode is InteractionMode.WallDraw) {
                    interactionController.mode = InteractionMode.WallDraw
                    currentMode = InteractionMode.WallDraw
                },
                NavigationToolItem("room", "Room", currentMode is InteractionMode.RoomDraw) {
                    interactionController.mode = InteractionMode.RoomDraw
                    currentMode = InteractionMode.RoomDraw
                },
                NavigationToolItem("catalog", "Catalog") {
                    scope.launch { scaffoldState.bottomSheetState.expand() }
                },
                NavigationToolItem("electrical", "Electrical", electricalMode) {
                    electricalMode = !electricalMode
                    if (electricalMode) {
                        overlayController.enable(electricalLayer)
                    } else {
                        overlayController.disable()
                    }
                },
                NavigationToolItem("gis", "GIS", showGisDialog) {
                    showGisDialog = true
                },
            )

            if (screenWidth >= layoutConfig.adaptiveWidthDp) {
                // Wide layout (>= 720dp): Navigation Rail along left
                KthemeNavigationRail(
                    modifier = Modifier
                        .align(Alignment.CenterStart)
                        .padding(8.dp),
                ) {
                    navItems.forEach { item ->
                        KthemeNavigationRailItem(
                            selected = item.isActive,
                            onClick = item.onClick,
                            icon = { KthemeText(item.label.take(1)) },
                            label = { KthemeText(item.label) },
                            modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp),
                        )
                    }
                }
            } else {
                // Phone / compact layout (< 720dp): Bottom Navigation Bar
                Column(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .padding(8.dp),
                ) {
                    // Primary tools row
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                    ) {
                        ToolButton("Select", currentMode is InteractionMode.Select) {
                            interactionController.mode = InteractionMode.Select
                            currentMode = InteractionMode.Select
                        }
                        ToolButton("Wall", currentMode is InteractionMode.WallDraw) {
                            interactionController.mode = InteractionMode.WallDraw
                            currentMode = InteractionMode.WallDraw
                        }
                        ToolButton("Room", currentMode is InteractionMode.RoomDraw) {
                            interactionController.mode = InteractionMode.RoomDraw
                            currentMode = InteractionMode.RoomDraw
                        }
                        ToolButton("Catalog") {
                            scope.launch { scaffoldState.bottomSheetState.expand() }
                        }
                        ToolButton("Electrical", electricalMode) {
                            electricalMode = !electricalMode
                            if (electricalMode) {
                                overlayController.enable(electricalLayer)
                            } else {
                                overlayController.disable()
                            }
                        }
                    }

                    // Secondary tools row
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 4.dp),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                    ) {
                        ToolButton("Styles") {
                            overlayScreen = OverlayScreen.STYLE_BROWSER
                        }
                        ToolButton("Templates") {
                            overlayScreen = OverlayScreen.ROOM_TEMPLATES
                        }
                        ToolButton("GIS", showGisDialog) {
                            showGisDialog = true
                        }
                        KthemeButton(
                            onClick = {
                                val selectedId = surfaceManager.sceneController.selectedObjectId
                                if (selectedId != null) {
                                    surfaceManager.sceneController.removeObject(selectedId)
                                }
                            },
                            modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp),
                            variant = KthemeButtonVariant.Tonal,
                        ) {
                            KthemeText("Delete")
                        }
                    }
                }
            }

            // Onboarding Overlay
            OnboardingOverlay(
                context = LocalContext.current,
                onDismiss = {},
            )
        }
    }
}

@Composable
private fun ToolButton(
    label: String,
    isActive: Boolean = false,
    onClick: () -> Unit,
) {
    KthemeButton(
        onClick = onClick,
        modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp),
        shape = RoundedCornerShape(KthemeComposeTheme.layout.cornerControlDp.dp),
        variant = if (isActive) KthemeButtonVariant.Brand else KthemeButtonVariant.Tonal,
    ) {
        KthemeText(label)
    }
}
